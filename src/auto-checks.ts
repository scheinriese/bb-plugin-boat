// The checks an automatic ship needs (push projects), run by the plugin
// itself in the task's sandbox at the pinned commit (docs/team/SPEC.md §5.12).
// No agent's words count. Which checks are required comes from the pinned
// commit's own package.json, worked out before any check runs and only once
// the checkout is confirmed to be the pin: from the package.json bytes VERIFY
// hashed against the pin's tree, never from a blob in git's object store (git
// doesn't check a blob it reads against its ID, so a forged loose object
// would pass): test always, typecheck and build when that manifest defines
// them. Before each check, and after the last, the plugin confirms HEAD is
// the pin and the checkout is exactly the pinned commit: the commit and every
// tree under it read raw and hashed against their IDs, every tracked file's
// bytes hashed and its exec bit compared with that tree, in the checkout the
// checks run in (VERIFY: forged objects, git's index flags, fsmonitor,
// filters, core.fileMode and core.worktree can't hide an edit; a file the
// commit's own .gitattributes give other line endings on checkout must be
// exactly what git's checkout writes for its verified blob), nothing
// untracked (git status), and no exclude rule or untracked .gitignore hiding
// a file. Every git call names the checkout's
// own git dir and work tree, with git's environment variables unset, pins
// the settings that change what git lists, and reads a fresh index built
// from the pin, never the checkout's own (no index flag, intent-to-add entry
// or index extension of the checkout's counts). A required check is never
// "none": a check that didn't run, or anything that keeps one from running,
// refuses the ship. Checks are decided per repo. A repo the owner gave
// checks of its own (`bb boat project set --check name@owner/repo=command`,
// src/projects.ts) runs those instead of package.json's, every one of them,
// in order, with the same verification before each and after the last; the
// checkout never decides which run. A repo with none of the project's checks
// and no package.json in the pin's verified tree, nor in the base's it lands
// on, runs none ("no checks defined for <repo>"), after the same
// verification before and after; a commit that deletes package.json refuses.
// A ship needs at least one repo that ran checks: never the review alone.
// Before a repo's checks, once its checkout is verified as the pin, the run
// installs its dependencies from the lockfile, frozen (DEPS, the project's
// dependencyInstall): a sandbox's node_modules from an older snapshot never
// fails the checks, and a package.json its lockfile doesn't match refuses. An install that fails, or that changes the checkout,
// refuses the ship with that reason, never as a failing check.
import { createHash } from "node:crypto";
import { checkEntry } from "../contract-consent.ts";
import { shellQuote } from "./providers/shell.ts";

export const AUTO_CHECKS = ["test", "typecheck", "build"] as const;

/**
 * A check the owner set for a project (src/projects.ts), run with bash in the
 * verified checkout of its repo instead of the approved commit's package.json
 * scripts.
 */
export interface ProjectCheck {
  name: string;
  command: string;
  /**
   * The repo it runs in (owner/name, lowercased; one of the project's): a
   * proposal always names one, the project's first repo unless it says
   * another. Absent: every repo of a ship (checks approved before checks
   * named their repo run where they ran then).
   */
  repo?: string;
}
/**
 * What an approval of a ship binds to (docs/team/SPEC.md §5.13): sha256 of
 * the checks it runs, names, commands and repos in order (checkEntry); none
 * (package.json's) is the hash of an empty list.
 */
export function checksHash(checks: readonly ProjectCheck[] | null | undefined): string {
  return createHash("sha256").update(JSON.stringify((checks ?? []).map(checkEntry))).digest("hex");
}
/** A check's name: a word of letters, digits, dots, dashes and underscores (the run's own output lines carry it). */
export const CHECK_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,39}$/;
/** The repo a check names: owner/name, as GitHub spells them (src/providers/boat/api.ts normalizeRepo). */
export const CHECK_REPO = /^[\w.-]+\/[\w.-]+$/;
/** A check as the owner reads it: its name, and the repo it runs in when it names one ("unit in acme/web"). */
export const checkLabel = (check: Pick<ProjectCheck, "name" | "repo">) => (check.repo === undefined ? check.name : `${check.name} in ${check.repo}`);
/** At most this many checks of a project's own, each one line of at most this many characters. */
export const MAX_PROJECT_CHECKS = 8;
export const MAX_CHECK_COMMAND = 2000;

/** Each check's time limit in the sandbox: 50 minutes (a real test suite can take 35). */
export const CHECK_LIMIT_SECONDS = 3000;
/**
 * The whole run's limit: each check's, for the three package.json checks or
 * the project's own, and 5 minutes more, so every check can use its whole
 * limit in sequence (155 minutes for package.json's three); and the
 * dependency install's own limit on top when it may run (`install`).
 */
export function checksTimeoutMs(checks: readonly ProjectCheck[] | null = null, install: DependencyInstall = "off"): number {
  return (CHECK_LIMIT_SECONDS * Math.max(AUTO_CHECKS.length, checks?.length ?? 0) + 300 + (install === "off" ? 0 : INSTALL_LIMIT_SECONDS)) * 1000;
}
export const CHECKS_TIMEOUT_MS = checksTimeoutMs();

/**
 * Whether a ship's check run installs a repo's dependencies first, with its
 * lockfile frozen (a project's dependencyInstall, `bb boat project set <id>
 * --install`): frozen (the default) when the lockfile or package.json
 * changed since this sandbox's last install the plugin ran there, or that
 * record or node_modules is missing; always, before every check run; off,
 * never.
 */
export const DEPENDENCY_INSTALL_MODES = ["frozen", "always", "off"] as const;
export type DependencyInstall = (typeof DEPENDENCY_INSTALL_MODES)[number];
export const DEFAULT_DEPENDENCY_INSTALL: DependencyInstall = "frozen";
/** The install's own time limit in the sandbox: 15 minutes, apart from the checks' own. */
export const INSTALL_LIMIT_SECONDS = 900;

export interface CheckTarget {
  path: string;
  head: string;
  /**
   * The commit the ship lands on there (the reviewed base): a repo whose
   * commit has no package.json runs no checks only when this has none
   * either. Needed for that repo; without it, it refuses.
   */
  base?: string | null;
  /**
   * The repo checked out there (owner/name): the project's checks that name
   * a repo run only in its checkout. Needed whenever one of them names one.
   */
  repo?: string | null;
}

export interface CheckRun {
  path: string;
  /** The check's name; for nochecks, the repo (or the checkout's path when it's unknown). */
  name: string;
  /** nochecks: no check is defined for this repo (no package.json in the approved commit, and none of the project's checks run there). */
  state: "pass" | "fail" | "none" | "nochecks";
  /** The exit code the plugin saw; null for none and nochecks. */
  exitCode: number | null;
  /** The last lines of a failing check's output. */
  detail: string[];
}

/** A repo's dependency install before its checks, as the run reported it. */
export interface InstallRun {
  path: string;
  /** owner/name when known. */
  repo: string | null;
  /** ran: it installed; skipped: it didn't need to (why); failed: it exited non-zero or didn't finish; changed: it changed the checkout. */
  state: "ran" | "skipped" | "failed" | "changed";
  /** Why it ran or was skipped (INSTALL_WHY's keys). */
  why: string;
  /** The command, as it ran or would have; null when none applies (no lockfile, say). */
  command: string | null;
  /** How long it ran; null when it didn't. */
  seconds: number | null;
  exitCode: number | null;
  /** A failing install's last lines (tokens hidden), or the files it changed. */
  detail: string[];
}

export type ChecksOutcome = { ok: true; runs: CheckRun[]; installs?: InstallRun[] } | { ok: false; reason: string; runs: CheckRun[]; installs?: InstallRun[] };

/**
 * Git settings that change what status and ls-files report about modified or
 * untracked files, pinned in every git call the check run makes (a -c on the
 * command line wins over every config scope: the repo's, config.worktree,
 * global, system). Not ignoring case (an untracked "makefile" beside a
 * tracked "Makefile" shows), no fsmonitor, untracked cache or stat shortcuts
 * (ignoreStat, checkStat, trustctime), no excludes or attributes file of the
 * sandbox's, no line-ending conversion, exec bits and symlinks taken as they
 * are, no precomposed Unicode, every untracked file listed, submodules never
 * ignored, and a work tree (not bare, not sparse) with its index in one
 * file (no split index), so the fresh index the run builds is the only one.
 */
export const PINNED_GIT_CONFIG = [
  "core.ignoreCase=false",
  "core.precomposeUnicode=false",
  "core.fsmonitor=false",
  "core.untrackedCache=false",
  "core.ignoreStat=false",
  "core.checkStat=default",
  "core.trustctime=true",
  "core.excludesFile=/dev/null",
  "core.attributesFile=/dev/null",
  "core.autocrlf=false",
  "core.fileMode=true",
  "core.symlinks=true",
  "core.bare=false",
  "core.sparseCheckout=false",
  "core.splitIndex=false",
  "status.showUntrackedFiles=all",
  "diff.ignoreSubmodules=none",
] as const;

/**
 * Run with the pinned commit, the checkout's path, the fresh index built
 * from the pin (git read-tree) and the run's own folder as its arguments,
 * and optionally a file to write the pin's package.json to, a file to
 * create when the pin's verified root tree has no package.json at all, and
 * the base the ship lands on, whose root tree (read raw and hashed the same
 * way) must have none either (the only word a repo's "no checks defined"
 * rests on; a commit that deletes package.json refuses as removed): exits 0
 * when the checkout the checks run in is exactly that commit, else prints a
 * kind (worktree, objects, manifest, changed, submodule, excluded,
 * ignorefile, removed, nobase, base, verify) and a detail on two lines and
 * exits 1. It reads the commit and
 * every tree under it raw (git cat-file --batch) and hashes each against its
 * ID itself: git checks a commit's root tree, but not a subtree or blob it
 * reads, so a forged loose object would otherwise pass. The fresh index must
 * hold exactly the files of those verified trees. Every git call
 * names the checkout's own .git and work tree, and a core.worktree (or a
 * top level elsewhere) refuses, so git always describes the files the
 * checks run on. It hashes those files itself, relative to the checkout
 * (git's blob format, sha1 or sha256), and compares each exec bit with the
 * tree's mode, so no index flag (assume-unchanged, skip-worktree), fsmonitor
 * answer, filter or core.fileMode in the checkout's own git config can make
 * an edited file look pinned; and git reads only the fresh index, so no
 * index flag, intent-to-add entry or extension in the checkout's own index
 * hides an untracked file or .gitignore. A file whose bytes aren't its
 * blob's passes only as exactly what git's own checkout writes for that blob
 * under the commit's own .gitattributes, and only when that's a line-ending
 * conversion (eol=crlf on *.bat, say): git checkout-index in a scratch repo
 * in the run's folder, holding only blobs read raw and hashed here, with the
 * commit's .gitattributes as its only attributes and no config of the
 * checkout's, the sandbox user's or the system's, so no filter runs (LFS
 * still counts as changed), and whose output may differ from the blob only
 * by CRs before LFs (working-tree-encoding and ident still count as
 * changed). Submodules aren't supported: they refuse.
 */
const VERIFY = String.raw`
const { execFileSync } = require("child_process");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const zlib = require("zlib");
const say = (kind, detail) => { process.stdout.write(kind + "\n" + String(detail).replace(/\s+/g, " ").slice(0, 300) + "\n"); process.exit(1); };
const [pin, target, index, scratch, manifest, absent, onto] = process.argv.slice(1);
if (!pin || !target || !index || !scratch) say("verify", "no commit, checkout, index or run folder");
// Every git call names this checkout's own git dir and work tree (no GIT_* variable or core.worktree moves it) and reads the fresh index built from the pin, never the checkout's own.
const pinned = ${JSON.stringify(PINNED_GIT_CONFIG.flatMap((setting) => ["-c", setting]))};
const env = { ...process.env, GIT_INDEX_FILE: index, GIT_NO_REPLACE_OBJECTS: "1" };
const base = ["--git-dir=" + path.join(target, ".git"), "--work-tree=" + target, ...pinned];
const git = (...args) => execFileSync("git", [...base, ...args], { cwd: target, env, maxBuffer: 1 << 30, stdio: ["ignore", "pipe", "pipe"] });
const setting = (...args) => { try { return git("config", ...args).toString().trim(); } catch { return ""; } };
try {
  const root = fs.realpathSync(target);
  const worktree = setting("--get-all", "core.worktree");
  if (worktree !== "") say("worktree", worktree);
  const perWorktree = path.resolve(target, git("rev-parse", "--git-path", "config.worktree").toString().trim());
  const elsewhere = fs.existsSync(perWorktree) ? setting("--file", perWorktree, "--get-all", "core.worktree") : "";
  if (elsewhere !== "") say("worktree", elsewhere);
  const top = git("rev-parse", "--show-toplevel").toString().trim();
  if (fs.realpathSync(top) !== root) say("worktree", top);
  const exclude = path.resolve(target, git("rev-parse", "--git-path", "info/exclude").toString().trim());
  let rules = "";
  try { rules = fs.readFileSync(exclude, "utf8"); } catch {}
  const rule = rules.split(/\r?\n/).find((line) => line.trim() !== "" && !line.trim().startsWith("#"));
  if (rule !== undefined) say("excluded", rule);
  // Files are read relative to the checkout the checks run in, never to where git says its top is.
  process.chdir(root);
  const algorithm = git("rev-parse", "--show-object-format").toString().trim() === "sha256" ? "sha256" : "sha1";
  const width = algorithm === "sha256" ? 32 : 20;
  // Objects read raw and hashed here against their IDs, never taken on git's word.
  const objects = (oids, kind = "objects") => {
    if (oids.length === 0) return [];
    const out = execFileSync("git", [...base, "cat-file", "--batch"], { cwd: target, env, input: oids.join("\n") + "\n", maxBuffer: 1 << 30, stdio: ["pipe", "pipe", "pipe"] });
    let at = 0;
    return oids.map((oid) => {
      const eol = out.indexOf(10, at);
      const [id, type, size] = out.toString("latin1", at, eol < 0 ? out.length : eol).split(" ");
      if (eol < 0 || id !== oid || !/^[0-9]+$/.test(size || "")) say(kind, oid + " is missing");
      const body = out.subarray(eol + 1, eol + 1 + Number(size));
      at = eol + 1 + Number(size) + 1;
      const hash = crypto.createHash(algorithm).update(type + " " + body.length + "\0").update(body).digest("hex");
      if (body.length !== Number(size) || hash !== oid) say(kind, type + " " + oid + " doesn't match its ID");
      return { type, body };
    });
  };
  // A tree's entries as git wrote them; modes as git gives them (canonical).
  const treeEntries = (oid, body, kind = "objects") => {
    const entries = [];
    for (let at = 0; at < body.length; ) {
      const space = body.indexOf(32, at);
      const nul = space < 0 ? -1 : body.indexOf(0, space);
      if (nul < 0 || nul + 1 + width > body.length) say(kind, "tree " + oid + " can't be read");
      const raw = parseInt(body.toString("latin1", at, space), 8);
      const type = raw & 0o170000;
      const mode = type === 0o40000 ? "040000" : type === 0o120000 ? "120000" : type === 0o160000 ? "160000" : type === 0o100000 ? (raw & 0o100 ? "100755" : "100644") : say(kind, "tree " + oid + " has an unknown mode");
      entries.push({ mode, name: body.toString("utf8", space + 1, nul), sha: body.toString("hex", nul + 1, nul + 1 + width) });
      at = nul + 1 + width;
    }
    return entries;
  };
  // A commit's root tree, both read raw and hashed against their IDs.
  const rootOf = (oid, kind) => {
    const [commit] = objects([oid], kind);
    const tree = commit.type === "commit" ? /^tree ([0-9a-f]+)\n/.exec(commit.body.toString("latin1")) : null;
    if (!tree || tree[1].length !== width * 2) say(kind, oid + " isn't a commit with a tree");
    return tree[1];
  };
  const pinTree = rootOf(pin, "objects");
  // Every tree under the pin, a level at a time.
  const trees = new Map();
  for (let level = [pinTree]; level.length > 0; ) {
    const unread = [...new Set(level)].filter((oid) => !trees.has(oid));
    level = [];
    objects(unread).forEach(({ type, body }, i) => {
      if (type !== "tree") say("objects", unread[i] + " isn't a tree");
      const entries = treeEntries(unread[i], body);
      for (const { mode, sha } of entries) if (mode === "040000") level.push(sha);
      trees.set(unread[i], entries);
    });
  }
  // The pin's files, in the order git ls-tree -r lists them.
  const files = [];
  const walk = (oid, prefix) => { for (const { mode, name, sha } of trees.get(oid)) mode === "040000" ? walk(sha, prefix + name + "/") : files.push({ mode, sha, file: prefix + name }); };
  walk(pinTree, "");
  // git read-tree doesn't check the subtrees it reads either: the fresh index must hold exactly these files.
  const expected = new Map(files.map(({ mode, sha, file }) => [file, mode + " " + sha + " 0"]));
  const staged = git("ls-files", "-s", "-z").toString("utf8").split("\0").filter((entry) => entry !== "");
  if (staged.length !== expected.size) say("objects", "the fresh index doesn't hold the pinned tree's files");
  for (const entry of staged) {
    const tab = entry.indexOf("\t");
    if (expected.get(entry.slice(tab + 1)) !== entry.slice(0, tab)) say("objects", entry.slice(tab + 1));
  }
  const blobHash = (body) => crypto.createHash(algorithm).update("blob " + body.length + "\0").update(body).digest("hex");
  // Files whose bytes aren't their blob's: each must be what git's checkout writes for it (below), or it refuses.
  const converted = [];
  for (const { mode, sha, file } of files) {
    const changed = file === "package.json" ? "manifest" : "changed";
    if (mode === "160000") say("submodule", file);
    let stat = null;
    try { stat = fs.lstatSync(file); } catch {}
    if (stat === null) say(changed, file + " is missing");
    if (mode === "120000" ? !stat.isSymbolicLink() : !stat.isFile()) say(changed, file);
    // The exec bit is the tree's, whatever core.fileMode says: 100755 runs, 100644 doesn't.
    if (mode === "100755" && (stat.mode & 0o100) === 0) say(changed, file + " isn't executable");
    if (mode === "100644" && (stat.mode & 0o111) !== 0) say(changed, file + " is executable");
    const body = mode === "120000" ? fs.readlinkSync(file, { encoding: "buffer" }) : fs.readFileSync(file);
    const hash = blobHash(body);
    if (hash !== sha) {
      // git never converts a symlink's target.
      if (mode === "120000") say(changed, file);
      converted.push({ mode, sha, file, hash, changed });
      continue;
    }
    // The manifest the required checks come from: these bytes, just hashed against the verified tree.
    if (file === "package.json" && manifest && mode !== "120000") fs.writeFileSync(manifest, body, { flag: "wx", mode: 0o600 });
  }
  if (converted.length > 0) {
    // What git's own checkout writes for each of them: git checkout-index of the verified blobs, under the commit's own
    // .gitattributes and nothing else, in a scratch repo of the run's that git sees
    // only through objects written here from bytes hashed against their IDs. No config of the checkout's, the sandbox
    // user's or the system's, no template, no info/attributes, no system attributes: so no filter (LFS) ever runs there.
    const attributes = files.filter(({ mode, file }) => (mode === "100644" || mode === "100755") && path.posix.basename(file) === ".gitattributes");
    const written = new Map();
    let blobs = new Map();
    if (attributes.length > 0) {
      const entries = [...attributes, ...converted.filter(({ file }) => !attributes.some((entry) => entry.file === file))];
      const oids = [...new Set(entries.map(({ sha }) => sha))];
      blobs = new Map(objects(oids).map(({ type, body }, i) => (type === "blob" ? [oids[i], body] : say("objects", oids[i] + " isn't a blob"))));
      const dir = fs.mkdtempSync(path.join(scratch, "checkout-"));
      try {
        const repo = path.join(dir, "git");
        const work = path.join(dir, "work");
        fs.mkdirSync(work);
        const clean = { PATH: process.env.PATH || "/usr/bin:/bin", HOME: dir, XDG_CONFIG_HOME: dir, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null", GIT_ATTR_NOSYSTEM: "1", GIT_NO_REPLACE_OBJECTS: "1", GIT_INDEX_FILE: path.join(dir, "index") };
        const run = (args, input) => execFileSync("git", args, { cwd: work, env: clean, input, maxBuffer: 1 << 30, stdio: ["pipe", "pipe", "pipe"] });
        run(["init", "--quiet", "--bare", "--template=", ...(algorithm === "sha256" ? ["--object-format=sha256"] : []), repo]);
        fs.rmSync(path.join(repo, "info"), { recursive: true, force: true });
        for (const [oid, body] of blobs) {
          fs.mkdirSync(path.join(repo, "objects", oid.slice(0, 2)), { recursive: true });
          fs.writeFileSync(path.join(repo, "objects", oid.slice(0, 2), oid.slice(2)), zlib.deflateSync(Buffer.concat([Buffer.from("blob " + body.length + "\0"), body])));
        }
        const scratchGit = ["--git-dir=" + repo, "--work-tree=" + work, ...pinned, "-c", "core.eol=lf"];
        run([...scratchGit, "update-index", "-z", "--index-info"], Buffer.from(entries.map(({ mode, sha, file }) => mode + " " + sha + "\t" + file + "\u0000").join(""), "utf8"));
        run([...scratchGit, "checkout-index", "--all", "--force"]);
        // Only a line-ending conversion counts: git put a CR before some LFs and changed nothing else. Any other one the
        // commit's .gitattributes ask for (working-tree-encoding, ident) could make the bytes the checks run mean
        // something other than the blob the review read, so it still counts as changed.
        const lf = (bytes) => bytes.toString("latin1").replace(/\r\n/g, "\n");
        for (const { file, sha } of converted) {
          let out = null;
          try { out = fs.readFileSync(path.join(work, file)); } catch {}
          if (out !== null && lf(out) === lf(blobs.get(sha))) written.set(file, blobHash(out));
        }
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    }
    // Anything else (an edit, LFS, a conversion the commit's own .gitattributes don't ask for) refuses.
    for (const { file, hash, changed } of converted) if (written.get(file) !== hash) say(changed, file);
    // A package.json git's checkout converted: the manifest is its blob, read raw and hashed against the verified tree.
    const pkg = converted.find(({ file }) => file === "package.json");
    if (pkg && manifest) fs.writeFileSync(manifest, blobs.get(pkg.sha), { flag: "wx", mode: 0o600 });
  }
  const hidden = git("ls-files", "-z", "--others", "--ignored", "--exclude-standard", "--directory").toString("utf8").split("\0").find((file) => /(^|\/)\.gitignore$/.test(file));
  if (hidden !== undefined) say("ignorefile", hidden);
  // No entry named package.json (file, link, folder or submodule) in the root tree just hashed against its ID: the commit
  // has none. Nor may the base it lands on, its root tree read and hashed the same way: a commit that deletes package.json
  // doesn't skip the checks.
  if (absent && !trees.get(pinTree).some(({ name }) => name === "package.json")) {
    if (!onto || !/^[0-9a-f]+$/.test(onto) || onto.length !== width * 2) say("nobase", onto || "none");
    const ontoTree = rootOf(onto, "base");
    const [{ type, body }] = objects([ontoTree], "base");
    if (type !== "tree") say("base", ontoTree + " isn't a tree");
    if (treeEntries(ontoTree, body, "base").some(({ name }) => name === "package.json")) say("removed", onto);
    fs.writeFileSync(absent, "", { flag: "wx", mode: 0o600 });
  }
} catch (error) {
  say("verify", error && error.message ? error.message : error);
}
`;

/**
 * The dependency install's plan for the checkout it runs in (the current
 * folder, just verified as the pin, so its package.json and lockfile are the
 * commit's), as one line: `skip <why>` without a package.json or lockfile;
 * else `<skip|run> <why> <key> <manager> <lockfile> <command>`. The manager
 * comes from the lockfile (package.json's packageManager picks among
 * several), its version from packageManager through corepack when the
 * sandbox has it, and yarn's flag from its major version (packageManager, or
 * a berry lockfile's __metadata); npm-shrinkwrap.json comes before
 * package-lock.json, as npm ci reads it. The key has two parts: the
 * lockfile's bytes, then package.json's (the root's, and each workspace
 * member's: those the lockfile lists, pnpm's importers, npm's packages, yarn
 * berry's @workspace: entries, bun.lock's workspaces; for a lockfile that
 * lists none it can read, yarn 1's or bun.lockb, the folders package.json's
 * workspaces globs match; each resolved through links first, and never one
 * that resolves outside the checkout or into node_modules), the
 * packageManager and the command. So a dependency added to package.json
 * alone installs too, and its frozen install fails as out of date instead
 * of the run skipping it. The record of the last install that passed here
 * holds the key, in the sandbox user's state folder (never in the
 * checkout), one file per checkout. frozen skips when the record matches
 * and node_modules (or yarn's .pnp.cjs) is there, and says which part
 * changed when it doesn't (changed: the lockfile; manifest: package.json or
 * the package manager); always never skips. A run forgets the record first,
 * so only an install that passed records one (`record <state> <key>
 * <command>`).
 */
const DEPS = String.raw`
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const sha = (data) => crypto.createHash("sha256").update(data).digest("hex");
const recordFile = (state) => path.join(state, sha(fs.realpathSync(".")).slice(0, 40) + ".json");
const say = (...fields) => { process.stdout.write(fields.join(" ") + "\n"); process.exit(0); };
const [action, ...args] = process.argv.slice(1);
if (action === "record") {
  const [state, key, ...command] = args;
  fs.mkdirSync(state, { recursive: true, mode: 0o700 });
  fs.writeFileSync(recordFile(state), JSON.stringify({ key, checkout: fs.realpathSync("."), command: command.join(" "), at: new Date().toISOString() }) + "\n", { mode: 0o600 });
  process.exit(0);
}
const [mode, state, corepack] = args;
const isFile = (file) => { try { return fs.statSync(file).isFile(); } catch { return false; } };
if (!isFile("package.json")) say("skip", "nopackage");
let manifest = null;
try { manifest = JSON.parse(fs.readFileSync("package.json", "utf8")); } catch {}
if (manifest === null || typeof manifest !== "object") say("skip", "badpackage");
const declared = typeof manifest.packageManager === "string" ? manifest.packageManager.trim() : "";
const pinned = /^(npm|pnpm|yarn|bun)@(\d+)/.exec(declared);
const LOCKFILES = [["pnpm-lock.yaml", "pnpm"], ["yarn.lock", "yarn"], ["bun.lock", "bun"], ["bun.lockb", "bun"], ["npm-shrinkwrap.json", "npm"], ["package-lock.json", "npm"]];
const present = LOCKFILES.filter(([file]) => isFile(file));
if (present.length === 0) say("skip", "nolockfile");
const [lockfile, manager] = present.find(([, name]) => pinned !== null && name === pinned[1]) || present[0];
const bytes = fs.readFileSync(lockfile);
const berry = () => (pinned !== null && pinned[1] === "yarn" ? Number(pinned[2]) >= 2 : /^__metadata:/m.test(bytes.toString("utf8")));
const flags = manager === "npm" ? "ci" : manager === "yarn" ? (berry() ? "install --immutable" : "install --frozen-lockfile") : "install --frozen-lockfile";
const viaCorepack = corepack === "1" && pinned !== null && pinned[1] === manager && manager !== "bun";
const command = (viaCorepack ? "corepack " : "") + manager + " " + flags;
// The workspace members (folders relative to the checkout) the lockfile lists, read from its own text; where it
// can't list them (yarn 1's, bun.lockb, one that doesn't parse), those package.json's workspaces globs match.
const root = fs.realpathSync(".");
const MAX_MEMBERS = 2000;
// A resolved path in the checkout, and not in its node_modules.
const inside = (real) => {
  const rel = path.relative(root, real);
  return rel !== "" && rel !== ".." && !rel.startsWith(".." + path.sep) && !path.isAbsolute(rel) && !rel.split(path.sep).includes("node_modules");
};
const clean = (entry) => path.posix.normalize(String(entry).replace(/\\/g, "/")).replace(/\/+$/, "");
const members = new Set();
let listed = false;
try {
  const text = bytes.toString("utf8");
  if (manager === "pnpm") {
    const importers = /^importers:[ \t]*\n((?:[ \t].*\n|[ \t]*\n)*)/m.exec(text);
    if (importers) for (const entry of importers[1].matchAll(/^  (?![ \t#])(.+?):[ \t]*$/gm)) members.add(entry[1].trim().replace(/^(['"])(.*)\1$/, "$2"));
    listed = true;
  } else if (manager === "npm") {
    for (const entry of Object.keys(JSON.parse(text).packages || {})) members.add(entry);
    listed = true;
  } else if (manager === "yarn") {
    for (const entry of text.matchAll(/@workspace:([^",\s]+)/g)) members.add(entry[1]);
    listed = /^__metadata:/m.test(text);
  } else if (lockfile === "bun.lock") {
    for (const entry of Object.keys(JSON.parse(text.replace(/,(\s*[}\]])/g, "$1")).workspaces || {})) members.add(entry);
    listed = true;
  }
} catch {}
if (!listed) {
  // The real folders in one (none outside the checkout, hidden or node_modules; never through a link).
  const folders = (dir) => {
    try {
      if (dir !== "." && !inside(fs.realpathSync(dir))) return [];
      return fs.readdirSync(dir, { withFileTypes: true }).filter((entry) => entry.isDirectory() && !entry.name.startsWith(".") && entry.name !== "node_modules").map((entry) => path.posix.join(dir, entry.name));
    } catch {
      return [];
    }
  };
  const below = (dir) => {
    const found = [dir];
    for (let at = 0; at < found.length && found.length < MAX_MEMBERS; at++) found.push(...folders(found[at]));
    return found;
  };
  const globs = Array.isArray(manifest.workspaces) ? manifest.workspaces : manifest.workspaces && Array.isArray(manifest.workspaces.packages) ? manifest.workspaces.packages : [];
  for (const glob of globs.slice(0, 100)) {
    // A negated glob is left out (it only ever removes members), as is one outside the checkout.
    if (typeof glob !== "string" || glob.startsWith("!")) continue;
    const pattern = clean(glob);
    if (pattern === "." || pattern === ".." || pattern.startsWith("../") || path.posix.isAbsolute(pattern)) continue;
    let dirs = ["."];
    for (const part of pattern.split("/")) {
      if (part === "**") dirs = dirs.flatMap(below);
      else if (/[*?]/.test(part)) {
        const match = new RegExp("^" + part.replace(/[.+^$(){}|[\]\\]/g, "\\$&").replace(/\*/g, ".*").replace(/\?/g, ".") + "$");
        dirs = dirs.flatMap((dir) => folders(dir).filter((sub) => match.test(path.posix.basename(sub))));
      } else dirs = dirs.map((dir) => path.posix.join(dir, part));
      dirs = [...new Set(dirs)].slice(0, MAX_MEMBERS);
    }
    for (const dir of dirs) members.add(dir);
    if (members.size >= MAX_MEMBERS) break;
  }
}
// Each member's package.json, resolved first: one that resolves outside the checkout or into node_modules (through a
// link), or isn't a file there, isn't read and doesn't count.
const manifests = [...new Set([...members].map(clean))]
  .filter((dir) => dir !== "." && dir !== "" && !path.posix.isAbsolute(dir) && dir !== ".." && !dir.startsWith("../") && !/^[\^~*]/.test(dir) && !/(^|\/)node_modules(\/|$)/.test(dir))
  .sort()
  .slice(0, MAX_MEMBERS)
  .flatMap((dir) => {
    try {
      const real = fs.realpathSync(path.posix.join(dir, "package.json"));
      return inside(real) && fs.statSync(real).isFile() ? [[dir, sha(fs.readFileSync(real))]] : [];
    } catch {
      return [];
    }
  });
const lockKey = sha(JSON.stringify([lockfile, sha(bytes)]));
const key = lockKey + "-" + sha(JSON.stringify([sha(fs.readFileSync("package.json")), manifests, declared, command]));
let file = null;
let recorded = null;
try { file = recordFile(state); recorded = String(JSON.parse(fs.readFileSync(file, "utf8")).key); } catch {}
const installed = ["node_modules", ".pnp.cjs", ".pnp.js"].some((name) => fs.existsSync(name));
const why = mode === "always" ? "always" : !installed ? "nomodules" : recorded === null ? "norecord" : recorded === key ? null : recorded.split("-")[0] !== lockKey ? "changed" : "manifest";
if (why === null) say("skip", "unchanged", key, manager, lockfile, command);
// Only an install that passes records one: until then, none (a record that can't be removed refuses the run).
if (file !== null) fs.rmSync(file, { force: true });
say("run", why, key, manager, lockfile, command);
`;

/** The project's own checks as the run takes them (null: none); throws on one it can't run as given. */
function ownChecks(checks: readonly ProjectCheck[] | null): readonly ProjectCheck[] | null {
  if (checks === null || checks.length === 0) return null;
  if (checks.length > MAX_PROJECT_CHECKS) throw new Error(`A project has at most ${MAX_PROJECT_CHECKS} checks.`);
  for (const { name, command, repo } of checks) {
    if (!CHECK_NAME.test(name)) throw new Error(`"${name}" isn't a check name.`);
    if (command.trim() === "" || command.length > MAX_CHECK_COMMAND || /[\r\n\0]/.test(command)) throw new Error(`The check ${name} needs a one-line command.`);
    if (repo !== undefined && !CHECK_REPO.test(repo)) throw new Error(`The check ${name} doesn't name a repo like owner/name.`);
  }
  if (new Set(checks.map(({ name }) => name)).size !== checks.length) throw new Error("Each check needs its own name.");
  return checks;
}

/**
 * What runs in each checkout, decided by the plugin before anything runs:
 * the project's checks for that repo (those naming it, and those naming
 * none), in order; null when none of them run there (package.json's, or
 * none without one). Throws on checks it can't run as given, and when a
 * check names a repo but a checkout's repo isn't known.
 */
export function checksPerRepo(targets: readonly CheckTarget[], checks: readonly ProjectCheck[] | null): (readonly ProjectCheck[] | null)[] {
  const own = ownChecks(checks);
  return targets.map((target) => {
    if (own === null) return null;
    const repo = target.repo?.trim().toLowerCase() || null;
    if (repo === null && own.some((check) => check.repo !== undefined))
      throw new Error(`the plugin can't tell which repo ${target.path} is, so it can't tell which of the project's checks run there`);
    const list = own.filter((check) => check.repo === undefined || check.repo.toLowerCase() === repo);
    return list.length > 0 ? list : null;
  });
}

/**
 * The script: per repo, HEAD and the checkout exactly at the pin; then the
 * project's own checks for that repo when the owner set some
 * (`checks`, checksPerRepo), or else the required checks from the pinned
 * manifest's bytes that check just hashed (written to the run's own folder,
 * hashed again with git hash-object against the pin's tree entry), or none
 * when neither the pin's verified tree nor its base's has a package.json;
 * each one after the same checks; then those checks again. A repo that runs
 * checks installs its dependencies first (`install`, DEPS), once the
 * checkout is verified, and stops the run when that fails or changes the
 * checkout.
 */
export function checksScript(targets: readonly CheckTarget[], checks: readonly ProjectCheck[] | null = null, install: DependencyInstall = DEFAULT_DEPENDENCY_INSTALL): string {
  if (!DEPENDENCY_INSTALL_MODES.includes(install)) throw new Error(`"${install}" isn't a dependency install setting (${DEPENDENCY_INSTALL_MODES.join(", ")}).`);
  const perRepo = checksPerRepo(targets, checks);
  // Reads a manifest on stdin; prints the names among argv it defines as a non-empty script string.
  const required = `node -e 'let t="";process.stdin.on("data",(c)=>t+=c).on("end",()=>{const s=(JSON.parse(t).scripts)||{};process.stdout.write(process.argv.slice(1).filter((n)=>typeof s[n]==="string"&&s[n].trim()).join(" "))})'`;
  /** package.json's checks in this checkout: the ones the pinned manifest defines; none when the pin has no package.json. */
  const manifestChecks = (index: number) => `# The required checks, once the checkout is the pin: from the package.json bytes VERIFY just hashed against the
# pin's verified tree, hashed again here against the tree's entry; never a blob from git's object store.
rm -f "$MANIFEST" "$ABSENT"
pinned "$MANIFEST" "$ABSENT" "$BASE"
if [ -f "$ABSENT" ]; then
  # VERIFY found no package.json in the pin's verified root tree nor in the base's it lands on, and none of the project's
  # checks run here: no checks. git must agree, listing both root trees itself (ls-tree checks the root tree it reads
  # against its ID; any error refuses).
  rm -f "$ABSENT"
  for REF in "$PIN" "$BASE"; do
    ROOT=$(G ls-tree -z --name-only "$REF" 2>/dev/null | tr '\\0' '\\n') || fail ${index} unverified
    if printf '%s\\n' "$ROOT" | grep -qxF package.json; then fail ${index} unverified; fi
  done
  echo "BOAT_CHECK_NONE_DEFINED ${index}"
else
  command -v npm >/dev/null 2>&1 || fail - nonpm
  G rev-parse --verify --quiet "$PIN:package.json" >/dev/null || fail ${index} nopackage
  [ -f "$MANIFEST" ] || fail ${index} badpackage
  [ "$(G hash-object --no-filters -- "$MANIFEST" 2>/dev/null)" = "$(G rev-parse --verify --quiet "$PIN:package.json" 2>/dev/null)" ] || fail ${index} unverified
  REQUIRED=$(${required} ${AUTO_CHECKS.join(" ")} <"$MANIFEST") || fail ${index} badpackage
  rm -f "$MANIFEST"
  echo "BOAT_CHECK_REQUIRED ${index} $REQUIRED"
  deps ${index}
  for NAME in ${AUTO_CHECKS.join(" ")}; do
    case " $REQUIRED " in
      *" $NAME "*)
        pinned
        $LIMIT npm run --silent "$NAME" >"$LOG" 2>&1
        CODE=$?
        echo "BOAT_CHECK ${index} $NAME $CODE"
        [ "$CODE" = 0 ] || tail -5 "$LOG" | sed "s/^/BOAT_CHECK_OUT ${index} $NAME /"
        ;;
      *) echo "BOAT_CHECK ${index} $NAME none" ;;
    esac
  done
fi`;
  /** The project's own checks for this repo, as the owner set them: all of them, in order, whatever the checkout holds. */
  const projectChecks = (index: number, list: readonly ProjectCheck[]) => `# The project's own checks for this repo, set by the owner: every one, in order, each after the same checks; the checkout never picks.
echo "BOAT_CHECK_REQUIRED ${index} ${list.map(({ name }) => name).join(" ")}"
${install === "off" ? "" : "# The dependency install reads the pin's package.json and lockfile: the checkout is verified first.\npinned\n"}deps ${index}
${list
  .map(
    ({ name, command }) => `pinned
$LIMIT bash -c ${shellQuote(command)} >"$LOG" 2>&1
CODE=$?
echo "BOAT_CHECK ${index} ${name} $CODE"
[ "$CODE" = 0 ] || tail -5 "$LOG" | sed "s/^/BOAT_CHECK_OUT ${index} ${name} /"`,
  )
  .join("\n")}`;
  /** What this checkout runs: the project's checks for its repo, or package.json's (none without one). */
  const runsHere = (index: number) => {
    const list = perRepo[index] ?? null;
    return list ? projectChecks(index, list) : manifestChecks(index);
  };
  return `set -uo pipefail
# No GIT_DIR, GIT_WORK_TREE, GIT_INDEX_FILE, GIT_CONFIG_PARAMETERS or the like from the sandbox's environment.
unset $(git rev-parse --local-env-vars 2>/dev/null)
export CI=1 GIT_TERMINAL_PROMPT=0 GIT_NO_REPLACE_OBJECTS=1 GIT_OPTIONAL_LOCKS=0
fail() { echo "BOAT_CHECK_ERROR $1 $2"; [ -n "\${3:-}" ] && printf '%s\\n' "$3" | tail -5 | sed 's/^/BOAT_CHECK_DETAIL /'; exit 3; }
VERIFY=${shellQuote(VERIFY)}
command -v node >/dev/null 2>&1 || fail - nonode
LIMIT=""
command -v timeout >/dev/null 2>&1 && LIMIT="timeout ${CHECK_LIMIT_SECONDS}"
# The dependency install before each repo's checks: frozen, always or off (the project's), with a limit of its own.
DEPS=${shellQuote(DEPS)}
INSTALL=${shellQuote(install)}
ILIMIT=""
command -v timeout >/dev/null 2>&1 && ILIMIT="timeout ${INSTALL_LIMIT_SECONDS}"
COREPACK=0
command -v corepack >/dev/null 2>&1 && COREPACK=1
# Where the record of each checkout's last install that passed is kept: the sandbox user's state, never a checkout.
DEPS_STATE="\${XDG_STATE_HOME:-\${HOME:-/tmp}/.local/state}/harbormaster/installs"
# In this checkout, verified as the pin just before: DEPS's plan, then the install with its lockfile frozen. A failing
# install stops the run (BOAT_INSTALL_DONE with its code, and its last lines), and so does one that changed the
# checkout: no tracked file changed, and nothing new that git doesn't ignore, or the ship would test another tree.
deps() {
  if [ "$INSTALL" = off ]; then echo "BOAT_INSTALL $1 skip off"; return 0; fi
  PLAN=$(node -e "$DEPS" plan "$INSTALL" "$DEPS_STATE" "$COREPACK" 2>"$ILOG") || fail "$1" depsplan "$(tail -n 1 "$ILOG")"
  IACT="" IWHY="" IKEY="" IPM="" ILOCK="" ICMD=""
  read -r IACT IWHY IKEY IPM ILOCK ICMD <<<"$PLAN"
  if [ "$IACT" != run ]; then echo "BOAT_INSTALL $1 skip \${IWHY:-unknown}\${ICMD:+ $ICMD}"; return 0; fi
  echo "BOAT_INSTALL $1 run $IWHY $ICMD"
  IENV="COREPACK_ENABLE_DOWNLOAD_PROMPT=0"
  [ "$IPM" = pnpm ] && IENV="$IENV npm_config_confirm_modules_purge=false"
  START=$SECONDS
  $ILIMIT env $IENV $ICMD </dev/null >"$ILOG" 2>&1
  CODE=$?
  echo "BOAT_INSTALL_DONE $1 $CODE $((SECONDS - START))"
  if [ "$CODE" != 0 ]; then
    tail -n 20 "$ILOG" | cut -c 1-300 | sed "s/^/BOAT_INSTALL_OUT $1 /"
    exit 3
  fi
  rm -f "$IDX" "$IDX.lock"
  OUT=$(G read-tree "$PIN" 2>&1) || fail "$1" index "$OUT"
  CHANGED=$(G status --porcelain --untracked-files=normal 2>&1) || fail "$1" dirty "$CHANGED"
  rm -f "$IDX"
  if [ -n "$CHANGED" ]; then
    echo "BOAT_INSTALL_CHANGED $1"
    printf '%s\\n' "$CHANGED" | head -n 5 | cut -c 1-300 | sed "s/^/BOAT_INSTALL_OUT $1 /"
    exit 3
  fi
  node -e "$DEPS" record "$DEPS_STATE" "$IKEY" $ICMD >/dev/null 2>&1 || echo "BOAT_INSTALL_UNRECORDED $1"
}
# The run's own folder (the checks' log, the fresh index), removed on every exit.
TMP=""
trap 'rm -rf "$TMP"' EXIT
trap 'exit 3' HUP INT TERM
TMP=$(mktemp -d) || fail - tmp
LOG="$TMP/log"
IDX="$TMP/index"
MANIFEST="$TMP/manifest"
ABSENT="$TMP/no-manifest"
ILOG="$TMP/install"
${targets
  .map(
    (target, index) => `T=${shellQuote(target.path)}
cd "$T" || fail ${index} missing
unset $(git rev-parse --local-env-vars 2>/dev/null)
export GIT_NO_REPLACE_OBJECTS=1
PIN=${shellQuote(target.head)}
BASE=${shellQuote(target.base ?? "")}
# git for this checkout only: its own .git and work tree, whatever the environment or core.worktree say,
# and the fresh index built from the pin (never the checkout's own .git/index).
G() { GIT_INDEX_FILE="$IDX" git --git-dir="$T/.git" --work-tree="$T" ${PINNED_GIT_CONFIG.map((setting) => `-c ${setting}`).join(" ")} "$@"; }
pinned() {
  [ "$(G rev-parse HEAD 2>/dev/null)" = "$PIN" ] || fail ${index} head "$(G rev-parse HEAD 2>&1)"
  # A fresh index from the pin: no flag, intent-to-add entry or extension in the checkout's own index counts.
  rm -f "$IDX" "$IDX.lock"
  OUT=$(G read-tree "$PIN" 2>&1) || fail ${index} index "$OUT"
  if ! VERDICT=$(node -e "$VERIFY" "$PIN" "$T" "$IDX" "$TMP" "$@" 2>&1); then
    KIND=$(printf '%s\n' "$VERDICT" | head -n 1 | tr -cd 'a-z')
    fail ${index} "\${KIND:-verify}" "$(printf '%s\n' "$VERDICT" | sed -n 2p)"
  fi
  DIRTY=$(G status --porcelain --untracked-files=all 2>&1) || fail ${index} dirty "$DIRTY"
  rm -f "$IDX"
  [ -z "$DIRTY" ] || fail ${index} dirty "$DIRTY"
}
${runsHere(index)}
pinned`,
  )
  .join("\n")}
echo "BOAT_CHECKS_DONE"
`;
}

/** Refusals that are a whole reason by themselves, the repo named after them. */
const REFUSALS: Record<string, string> = {
  removed: "package.json removed; checks can't be skipped by deleting it",
};

const ERRORS: Record<string, string> = {
  nonode: "the sandbox has no node, so the plugin can't run the checks",
  nonpm: "the sandbox has no npm, so the plugin can't run the checks",
  missing: "the checkout is gone",
  head: "HEAD isn't the approved commit",
  dirty: "the checkout has uncommitted changes",
  manifest: "its package.json isn't the approved commit's (something changed it)",
  objects: "a git object of the approved commit doesn't match its ID (something rewrote it in the checkout's .git), so the plugin can't tell what the commit holds",
  unverified: "the plugin couldn't verify the approved commit's package.json against the commit, so it can't tell which checks are required",
  changed: "a tracked file isn't the approved commit's (an edit git's index flags or settings would hide still counts)",
  excluded: "its .git/info/exclude has rules that hide files from git status, so the plugin can't tell what's in the checkout",
  ignorefile: "an untracked .gitignore hides files from git status, so the plugin can't tell what's in the checkout",
  submodule: "the approved commit has submodules, and the plugin can't verify their files",
  worktree: "its git config points the work tree somewhere else (core.worktree), so git wouldn't be looking at the files the checks run on",
  verify: "the plugin couldn't compare the checkout with the approved commit",
  index: "the plugin couldn't build a fresh index from the approved commit",
  tmp: "the sandbox has no temporary folder for the check run",
  nopackage: "the approved commit has no package.json, so the plugin has no test script to run",
  nobase: "the approved commit has no package.json, and the plugin doesn't know the base it lands on, so it can't tell whether the commit removed it",
  base: "the plugin couldn't read the base the approved commit lands on (its commit and root tree must match their IDs), so it can't tell whether the commit removed package.json",
  badpackage: "the approved commit's package.json can't be read",
  depsplan: "the plugin couldn't work out the dependency install from the approved commit's package.json and lockfile",
};

/** Why an install ran or was skipped, as the run's DEPS said it. */
export const INSTALL_WHY: Record<string, string> = {
  off: "off for this project",
  nopackage: "no package.json",
  badpackage: "package.json can't be read",
  nolockfile: "no lockfile",
  unchanged: "lockfile unchanged since the last install",
  always: "set to always",
  nomodules: "no node_modules",
  norecord: "no record of an earlier install",
  changed: "lockfile changed",
  manifest: "package.json or the package manager changed",
};

/**
 * Hides what looks like a credential in a line of an install's output: a
 * password in a link, an `_authToken=` or `token:` value, a Bearer or Basic
 * header, and npm, GitHub, GitLab and Slack tokens.
 */
export function redactSecrets(line: string): string {
  return line
    .replace(/\b([a-z][a-z0-9+.-]*:\/\/)[^\s/@]+@/gi, "$1***@")
    .replace(/\b(Bearer|Basic|token)\s+[A-Za-z0-9._~+/=-]{8,}/gi, "$1 ***")
    .replace(/(_authToken|_auth|_password|authorization|password|passwd|secret|token|api[_-]?key)(["']?\s*[=:]\s*["']?)[^\s"',;]+/gi, "$1$2***")
    .replace(/\b(npm_|gh[pousr]_|github_pat_|glpat-|xox[abpr]-)[A-Za-z0-9_-]{6,}/g, "$1***");
}

/** A failing install's cause, from its exit code and last lines: the lockfile, the registry, the network, or its last line. */
function installCause(run: InstallRun): string {
  const text = run.detail.join("\n");
  const bin = run.command?.split(" ").find((word) => word !== "corepack") ?? "the package manager";
  if (run.exitCode === null) return "it didn't finish";
  if (run.exitCode === 124) return `it timed out after ${INSTALL_LIMIT_SECONDS / 60} minutes`;
  if (run.exitCode === 127) return `${bin} isn't installed in the sandbox`;
  if (/ERR_PNPM_OUTDATED_LOCKFILE|ERR_PNPM_LOCKFILE_CONFIG_MISMATCH|not up to date with|are in sync|lockfile needs to be updated|would have been modified by this install|lockfile had changes, but lockfile is frozen|Missing: .* from lock file|Invalid: lock file/i.test(text))
    return "lockfile is out of date with package.json";
  if (/\bE40[13]\b|ERR_PNPM_FETCH_40[13]|\b40[13] (Unauthorized|Forbidden)\b|authentication (token|required)|Unable to authenticate/i.test(text)) return "the registry refused access (check the sandbox's registry login)";
  if (/\bE404\b|ERR_PNPM_FETCH_404|\b404 Not Found\b|ERR_PNPM_NO_MATCHING_VERSION|No matching version/i.test(text)) return "a package or version wasn't found in the registry";
  if (/ENOTFOUND|EAI_AGAIN|ETIMEDOUT|ECONNREFUSED|ECONNRESET|ENETUNREACH|socket hang up|getaddrinfo|ERR_PNPM_META_FETCH_FAIL|network (error|request|connection)/i.test(text))
    return "the registry couldn't be reached (network error)";
  const last = [...run.detail].reverse().find((line) => !/complete log of this run|^\s*(npm (ERR|error)!?)?\s*$/i.test(line));
  const said = last?.replace(/^npm (ERR!|error)\s*/i, "").trim();
  return said ? `exited ${run.exitCode}: ${said.slice(0, 200)}` : `exited ${run.exitCode}`;
}

/** The ship's refusal for an install that failed or changed the checkout (`several`: name the repo). */
function installRefusal(run: InstallRun, several: boolean): string {
  const where = several ? ` in ${run.repo ?? run.path}` : "";
  if (run.state === "changed")
    return `the dependency install (${run.command})${where} changed the checkout (${run.detail.slice(0, 3).join(", ") || "files"}), so the plugin won't ship a tree other than the reviewed commit`;
  return `dependency install failed (${run.command})${where}: ${installCause(run)}`;
}

/** Each repo's install, as the run reported it (the first report per repo counts). */
export function parseInstalls(stdout: string, targets: readonly CheckTarget[]): InstallRun[] {
  const installs: InstallRun[] = [];
  for (const [index, target] of targets.entries()) {
    const said = new RegExp(`^BOAT_INSTALL ${index} (skip|run) (\\w+)(?: (.+))?$`, "m").exec(stdout);
    if (!said) continue;
    const base = { path: target.path, repo: target.repo?.trim() || null, why: said[2]!, command: said[3]?.trim() || null };
    if (said[1] === "skip") {
      installs.push({ ...base, state: "skipped", seconds: null, exitCode: null, detail: [] });
      continue;
    }
    const done = new RegExp(`^BOAT_INSTALL_DONE ${index} (\\d+) (\\d+)$`, "m").exec(stdout);
    const detail = [...stdout.matchAll(new RegExp(`^BOAT_INSTALL_OUT ${index} (.*)$`, "gm"))].map((line) => redactSecrets(line[1]!.trim()).slice(0, 300)).filter(Boolean);
    const exitCode = done ? Number(done[1]) : null;
    const changed = new RegExp(`^BOAT_INSTALL_CHANGED ${index}$`, "m").test(stdout);
    installs.push({
      ...base,
      state: exitCode !== 0 ? "failed" : changed ? "changed" : "ran",
      seconds: done ? Number(done[2]) : null,
      exitCode,
      detail: detail.slice(-(changed && exitCode === 0 ? 5 : 20)),
    });
  }
  return installs;
}

/** An install as the owner reads it: "ran pnpm install --frozen-lockfile (lockfile changed) in 12 s", "skipped (no lockfile)". */
export function installText(run: InstallRun): string {
  const why = INSTALL_WHY[run.why] ?? run.why;
  if (run.state === "skipped") return `skipped (${why})${run.command ? `: ${run.command}` : ""}`;
  if (run.state === "ran") return `ran ${run.command} (${why}) in ${run.seconds ?? 0} s`;
  if (run.state === "changed") return `ran ${run.command} (${why}) in ${run.seconds ?? 0} s, but it changed the checkout: ${run.detail.slice(0, 3).join(", ")}`;
  return `failed: ${run.command} (${why})${run.seconds !== null ? ` after ${run.seconds} s` : ""}: ${installCause(run)}`;
}

/**
 * What the run showed, and whether the ship may go on, repo by repo: first,
 * each repo's dependency install (installs, parseInstalls) passed or wasn't
 * needed; one that failed or changed the checkout refuses with that reason,
 * never as a failing check. Then the checks (parseRuns).
 */
export function parseChecks(stdout: string, targets: readonly CheckTarget[], exitCode: number | null, checks: readonly ProjectCheck[] | null = null): ChecksOutcome {
  const installs = parseInstalls(stdout, targets);
  const outcome = parseRuns(stdout, targets, exitCode, checks);
  const broken = installs.find((run) => run.state === "failed" || run.state === "changed");
  if (broken) return { ok: false, reason: installRefusal(broken, targets.length > 1), runs: outcome.runs, installs };
  return { ...outcome, installs };
}

/**
 * The checks the run showed, and whether the ship may go on, repo by repo. Where
 * the project's own checks run (`checks`, as checksScript ran them, through
 * checksPerRepo): every one of them ran there and passed. Elsewhere: every
 * check the pinned manifest requires ran and passed (tests are always
 * required), and none of them was skipped; or, only when the run said
 * neither the pin nor its base has a package.json, nothing ran there ("no
 * checks defined"). Each repo says which of these it is exactly once, and at
 * least one repo ran checks.
 */
function parseRuns(stdout: string, targets: readonly CheckTarget[], exitCode: number | null, checks: readonly ProjectCheck[] | null): ChecksOutcome {
  let perRepo: (readonly ProjectCheck[] | null)[];
  try {
    perRepo = checksPerRepo(targets, checks);
  } catch (error) {
    return { ok: false, runs: [], reason: error instanceof Error ? error.message : String(error) };
  }
  const namesOf = (index: number): readonly string[] => perRepo[index]?.map(({ name }) => name) ?? AUTO_CHECKS;
  const runs: CheckRun[] = [];
  for (const match of stdout.matchAll(/^BOAT_CHECK (\d+) (\S+) (none|\d+)$/gm)) {
    const target = targets[Number(match[1])];
    const name = match[2]!;
    if (!target || !namesOf(Number(match[1])).includes(name)) continue;
    const none = match[3] === "none";
    const code = none ? null : Number(match[3]);
    const detail = [...stdout.matchAll(new RegExp(`^BOAT_CHECK_OUT ${match[1]} ${name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")} (.*)$`, "gm"))].map((line) => line[1]!.trim()).filter(Boolean);
    runs.push({ path: target.path, name, state: none ? "none" : code === 0 ? "pass" : "fail", exitCode: code, detail });
  }
  const error = stdout.match(/^BOAT_CHECK_ERROR (\S+) (\w+)$/m);
  if (error) {
    const target = error[1] === "-" ? null : targets[Number(error[1])];
    const detail = [...stdout.matchAll(/^BOAT_CHECK_DETAIL (.*)$/gm)].map((line) => line[1]!.trim()).filter(Boolean);
    const refusal = REFUSALS[error[2]!];
    if (refusal && target) return { ok: false, runs, reason: `${refusal} (in ${target.repo?.trim() || target.path})` };
    return { ok: false, runs, reason: `the plugin couldn't run the checks${target ? ` in ${target.path}` : ""}: ${ERRORS[error[2]!] ?? error[2]}${detail.length ? ` (${detail.at(-1)})` : ""}` };
  }
  // The run ends with its marker and exits 0: lines a check's process wrote into the run's own output before killing it don't count.
  if (!stdout.includes("BOAT_CHECKS_DONE") || exitCode !== 0) return { ok: false, runs, reason: `the plugin's check run didn't finish (exit code ${exitCode ?? "unknown"})` };
  const unchecked: CheckRun[] = [];
  for (const [index, target] of targets.entries()) {
    const own = perRepo[index]?.map(({ name }) => name) ?? null;
    const names = namesOf(index);
    const mine = runs.filter((run) => run.path === target.path);
    const lines = [...stdout.matchAll(new RegExp(`^BOAT_CHECK_REQUIRED ${index}(?: (.*))?$`, "gm"))];
    const undefinedHere = [...stdout.matchAll(new RegExp(`^BOAT_CHECK_NONE_DEFINED ${index}$`, "gm"))];
    // Each repo says once which checks it runs: a second line (a check's output, say) refuses.
    if (lines.length + undefinedHere.length > 1) return { ok: false, runs, reason: `the plugin's check run in ${target.path} said more than once which checks it runs` };
    if (undefinedHere.length === 1) {
      // No package.json in the pin, by the verified tree: allowed only where none of the project's checks run, and only if nothing ran.
      if (own) return { ok: false, runs, reason: `the plugin's check run in ${target.path} didn't run the project's checks` };
      if (mine.length > 0) return { ok: false, runs, reason: `the plugin's check run in ${target.path} ran ${mine[0]!.name}, though no checks are defined there` };
      unchecked.push({ path: target.path, name: target.repo?.trim() || target.path, state: "nochecks", exitCode: null, detail: [] });
      continue;
    }
    const line = lines[0];
    if (!line) return { ok: false, runs, reason: `the plugin's check run in ${target.path} didn't say which checks ${own ? "of the project's it ran" : "the approved commit requires"}` };
    const required = (line[1] ?? "").split(" ").filter(Boolean);
    // The project's own checks: all of them, in the owner's order, never fewer or others.
    if (own && required.join(" ") !== own.join(" ")) return { ok: false, runs, reason: `the plugin's check run in ${target.path} didn't run the project's checks` };
    if (!own && !required.includes("test")) return { ok: false, runs, reason: `the approved commit in ${target.path} has no test script, and an automatic ship needs a passing test run` };
    for (const name of names) {
      const results = mine.filter((run) => run.name === name);
      if (results.length !== 1) return { ok: false, runs, reason: `the plugin's check run in ${target.path} has no single result for ${name}` };
      // A required check is never "none", and one the manifest doesn't define never ran.
      if (required.includes(name) && results[0]!.state === "none")
        return { ok: false, runs, reason: own ? `${name} is one of the project's checks but didn't run in ${target.path}` : `${name} is required by the approved commit's package.json in ${target.path} but didn't run` };
      if (!required.includes(name) && results[0]!.state !== "none") return { ok: false, runs, reason: `the plugin's check run in ${target.path} ran ${name}, which the approved commit doesn't define` };
    }
  }
  // Each repo that ran none is in the outcome too, after the checks that ran, for the audit: "no checks defined for <repo>".
  const all = [...runs, ...unchecked];
  // Never on the review alone: at least one repo of the ship ran checks.
  if (targets.length > 0 && unchecked.length === targets.length)
    return {
      ok: false,
      runs: all,
      reason: `none of the repos it lands in has checks to run (no package.json, and none of the project's checks), and a ship needs at least one checked repo; give the project checks for one of them (--check name@owner/repo=command)`,
    };
  const failing = runs.filter((run) => run.state === "fail");
  if (failing.length > 0)
    return {
      ok: false,
      runs: all,
      reason: `the checks the plugin ran failed: ${failing.map((run) => `${run.name} exited ${run.exitCode}${run.exitCode === 124 ? " (timed out)" : ""}${failing.length === 1 && run.detail.length ? ` (${run.detail.at(-1)})` : ""}`).join(", ")}`,
    };
  return { ok: true, runs: all };
}

/** What the run records for a repo with no checks: "no checks defined for <repo>". */
export const noChecksText = (run: Pick<CheckRun, "name">) => `no checks defined for ${run.name}`;

/**
 * For the audit: each repo's dependency install first (`installs`), then one
 * line per check, the repo named only when there are several; one line for
 * each repo with no checks defined.
 */
export function checkStates(runs: readonly CheckRun[], installs: readonly InstallRun[] = []): { name: string; state: string }[] {
  const several = new Set([...runs, ...installs].map((run) => run.path)).size > 1;
  return [
    ...installs.map((run) => ({ name: several ? `${run.path.split("/").at(-1)}:dependency install` : "dependency install", state: installText(run) })),
    ...runs.map((run) =>
    run.state === "nochecks"
      ? { name: run.name.split("/").at(-1)!, state: noChecksText(run) }
      : { name: several ? `${run.path.split("/").at(-1)}:${run.name}` : run.name, state: run.state === "none" ? "none" : `${run.state} (exit ${run.exitCode})` },
    ),
  ];
}
