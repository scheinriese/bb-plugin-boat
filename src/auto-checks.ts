// The checks an automatic ship needs (push projects), run by the plugin
// itself in the task's sandbox at the pinned commit (docs/team/SPEC.md §5.12).
// No agent's words count. Which checks are required comes from the pinned
// commit's own package.json (git cat-file blob <pin>:package.json, with
// replace objects off), read before anything runs: test always, typecheck
// and build when that manifest defines them. Before each check, and after the
// last, the plugin confirms HEAD is the pin and the checkout is exactly the
// pinned commit: every tracked file's bytes hashed and compared with the
// pinned tree (VERIFY: git's index flags, fsmonitor and filters can't hide an
// edit), nothing untracked (git status, with the checkout's own excludes
// file and fsmonitor off), and no exclude rule or untracked .gitignore
// hiding a file. A required check is never "none": a check that didn't run,
// or anything that keeps one from running, refuses the ship.
import { shellQuote } from "./providers/shell.ts";

export const AUTO_CHECKS = ["test", "typecheck", "build"] as const;
export type AutoCheckName = (typeof AUTO_CHECKS)[number];

/** Each check's time limit in the sandbox, and the whole run's. */
export const CHECK_LIMIT_SECONDS = 1200;
export const CHECKS_TIMEOUT_MS = (CHECK_LIMIT_SECONDS * AUTO_CHECKS.length + 300) * 1000;

export interface CheckTarget {
  path: string;
  head: string;
}

export interface CheckRun {
  path: string;
  name: AutoCheckName;
  state: "pass" | "fail" | "none";
  /** The exit code the plugin saw; null for none. */
  exitCode: number | null;
  /** The last lines of a failing check's output. */
  detail: string[];
}

export type ChecksOutcome = { ok: true; runs: CheckRun[] } | { ok: false; reason: string; runs: CheckRun[] };

/**
 * Run in the checkout with the pinned commit as its argument: exits 0 when
 * the checkout is exactly that commit, else prints a kind (manifest, changed,
 * submodule, excluded, ignorefile, verify) and a detail on two lines and
 * exits 1. It hashes the files itself (git's blob format, sha1 or sha256), so
 * no index flag (assume-unchanged, skip-worktree), fsmonitor answer or
 * filter in the checkout's own git config can make an edited file look
 * pinned. Files git would convert on checkout (eol=crlf, LFS) count as
 * changed, and submodules aren't supported: both refuse.
 */
const VERIFY = String.raw`
const { execFileSync } = require("child_process");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const say = (kind, detail) => { process.stdout.write(kind + "\n" + String(detail).replace(/\s+/g, " ").slice(0, 300) + "\n"); process.exit(1); };
const git = (...args) => execFileSync("git", ["-c", "core.fsmonitor=false", "-c", "core.untrackedCache=false", "-c", "core.excludesFile=/dev/null", ...args], { maxBuffer: 1 << 30, stdio: ["ignore", "pipe", "pipe"] });
try {
  const pin = process.argv[1];
  const exclude = path.resolve(git("rev-parse", "--git-path", "info/exclude").toString().trim());
  let rules = "";
  try { rules = fs.readFileSync(exclude, "utf8"); } catch {}
  const rule = rules.split(/\r?\n/).find((line) => line.trim() !== "" && !line.trim().startsWith("#"));
  if (rule !== undefined) say("excluded", rule);
  process.chdir(git("rev-parse", "--show-toplevel").toString().trim());
  const algorithm = git("rev-parse", "--show-object-format").toString().trim() === "sha256" ? "sha256" : "sha1";
  for (const entry of git("ls-tree", "-r", "-z", "--full-tree", pin).toString("utf8").split("\0")) {
    if (entry === "") continue;
    const tab = entry.indexOf("\t");
    const [mode, , sha] = entry.slice(0, tab).split(" ");
    const file = entry.slice(tab + 1);
    const changed = file === "package.json" ? "manifest" : "changed";
    if (mode === "160000") say("submodule", file);
    let stat = null;
    try { stat = fs.lstatSync(file); } catch {}
    if (stat === null) say(changed, file + " is missing");
    if (mode === "120000" ? !stat.isSymbolicLink() : !stat.isFile()) say(changed, file);
    const body = mode === "120000" ? fs.readlinkSync(file, { encoding: "buffer" }) : fs.readFileSync(file);
    const hash = crypto.createHash(algorithm).update("blob " + body.length + "\0").update(body).digest("hex");
    if (hash !== sha) say(changed, file);
  }
  const hidden = git("ls-files", "-z", "--others", "--ignored", "--exclude-standard", "--directory").toString("utf8").split("\0").find((file) => /(^|\/)\.gitignore$/.test(file));
  if (hidden !== undefined) say("ignorefile", hidden);
} catch (error) {
  say("verify", error && error.message ? error.message : error);
}
`;

/**
 * The script: per repo, HEAD and the checkout exactly at the pin; the
 * required checks from the pinned manifest; each one after the same checks;
 * then those checks again.
 */
export function checksScript(targets: readonly CheckTarget[]): string {
  // Reads a manifest on stdin; prints the names among argv it defines as a non-empty script string.
  const required = `node -e 'let t="";process.stdin.on("data",(c)=>t+=c).on("end",()=>{const s=(JSON.parse(t).scripts)||{};process.stdout.write(process.argv.slice(1).filter((n)=>typeof s[n]==="string"&&s[n].trim()).join(" "))})'`;
  return `set -uo pipefail
export CI=1 GIT_TERMINAL_PROMPT=0 GIT_NO_REPLACE_OBJECTS=1 GIT_OPTIONAL_LOCKS=0
fail() { echo "BOAT_CHECK_ERROR $1 $2"; [ -n "\${3:-}" ] && printf '%s\\n' "$3" | tail -5 | sed 's/^/BOAT_CHECK_DETAIL /'; exit 3; }
VERIFY=${shellQuote(VERIFY)}
command -v node >/dev/null 2>&1 || fail - nonode
command -v npm >/dev/null 2>&1 || fail - nonpm
LIMIT=""
command -v timeout >/dev/null 2>&1 && LIMIT="timeout ${CHECK_LIMIT_SECONDS}"
LOG=$(mktemp)
${targets
  .map(
    (target, index) => `cd ${shellQuote(target.path)} || fail ${index} missing
PIN=${shellQuote(target.head)}
pinned() {
  [ "$(git rev-parse HEAD 2>/dev/null)" = "$PIN" ] || fail ${index} head "$(git rev-parse HEAD 2>&1)"
  DIRTY=$(git -c core.fsmonitor=false -c core.untrackedCache=false -c core.excludesFile=/dev/null status --porcelain --untracked-files=all 2>&1) || fail ${index} dirty "$DIRTY"
  [ -z "$DIRTY" ] || fail ${index} dirty "$DIRTY"
  if ! VERDICT=$(node -e "$VERIFY" "$PIN" 2>&1); then
    KIND=$(printf '%s\n' "$VERDICT" | head -n 1 | tr -cd 'a-z')
    fail ${index} "\${KIND:-verify}" "$(printf '%s\n' "$VERDICT" | sed -n 2p)"
  fi
}
[ "$(git rev-parse HEAD 2>/dev/null)" = "$PIN" ] || fail ${index} head "$(git rev-parse HEAD 2>&1)"
git rev-parse --verify --quiet "$PIN:package.json" >/dev/null || fail ${index} nopackage
REQUIRED=$(git cat-file blob "$PIN:package.json" | ${required} ${AUTO_CHECKS.join(" ")}) || fail ${index} badpackage
echo "BOAT_CHECK_REQUIRED ${index} $REQUIRED"
pinned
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
pinned`,
  )
  .join("\n")}
rm -f "$LOG"
echo "BOAT_CHECKS_DONE"
`;
}

const ERRORS: Record<string, string> = {
  nonode: "the sandbox has no node, so the plugin can't run the checks",
  nonpm: "the sandbox has no npm, so the plugin can't run the checks",
  missing: "the checkout is gone",
  head: "HEAD isn't the approved commit",
  dirty: "the checkout has uncommitted changes",
  manifest: "its package.json isn't the approved commit's (something changed it)",
  changed: "a tracked file isn't the approved commit's (an edit git's index flags or settings would hide still counts)",
  excluded: "its .git/info/exclude has rules that hide files from git status, so the plugin can't tell what's in the checkout",
  ignorefile: "an untracked .gitignore hides files from git status, so the plugin can't tell what's in the checkout",
  submodule: "the approved commit has submodules, and the plugin can't verify their files",
  verify: "the plugin couldn't compare the checkout with the approved commit",
  nopackage: "the approved commit has no package.json, so the plugin has no test script to run",
  badpackage: "the approved commit's package.json can't be read",
};

/**
 * What the run showed, and whether the ship may go on: every check the
 * pinned manifest requires ran and passed (tests are always required), and
 * none of them was skipped.
 */
export function parseChecks(stdout: string, targets: readonly CheckTarget[], exitCode: number | null): ChecksOutcome {
  const runs: CheckRun[] = [];
  for (const match of stdout.matchAll(/^BOAT_CHECK (\d+) (test|typecheck|build) (none|\d+)$/gm)) {
    const target = targets[Number(match[1])];
    if (!target) continue;
    const name = match[2] as AutoCheckName;
    const none = match[3] === "none";
    const code = none ? null : Number(match[3]);
    const detail = [...stdout.matchAll(new RegExp(`^BOAT_CHECK_OUT ${match[1]} ${name} (.*)$`, "gm"))].map((line) => line[1]!.trim()).filter(Boolean);
    runs.push({ path: target.path, name, state: none ? "none" : code === 0 ? "pass" : "fail", exitCode: code, detail });
  }
  const error = stdout.match(/^BOAT_CHECK_ERROR (\S+) (\w+)$/m);
  if (error) {
    const target = error[1] === "-" ? null : targets[Number(error[1])];
    const detail = [...stdout.matchAll(/^BOAT_CHECK_DETAIL (.*)$/gm)].map((line) => line[1]!.trim()).filter(Boolean);
    return { ok: false, runs, reason: `the plugin couldn't run the checks${target ? ` in ${target.path}` : ""}: ${ERRORS[error[2]!] ?? error[2]}${detail.length ? ` (${detail.at(-1)})` : ""}` };
  }
  if (!stdout.includes("BOAT_CHECKS_DONE")) return { ok: false, runs, reason: `the plugin's check run didn't finish (exit code ${exitCode ?? "unknown"})` };
  for (const [index, target] of targets.entries()) {
    const line = stdout.match(new RegExp(`^BOAT_CHECK_REQUIRED ${index}(?: (.*))?$`, "m"));
    if (!line) return { ok: false, runs, reason: `the plugin's check run in ${target.path} didn't say which checks the approved commit requires` };
    const required = (line[1] ?? "").split(" ").filter(Boolean);
    if (!required.includes("test")) return { ok: false, runs, reason: `the approved commit in ${target.path} has no test script, and an automatic ship needs a passing test run` };
    for (const name of AUTO_CHECKS) {
      const results = runs.filter((run) => run.path === target.path && run.name === name);
      if (results.length !== 1) return { ok: false, runs, reason: `the plugin's check run in ${target.path} has no single result for ${name}` };
      // A required check is never "none", and one the manifest doesn't define never ran.
      if (required.includes(name) && results[0]!.state === "none") return { ok: false, runs, reason: `${name} is required by the approved commit's package.json in ${target.path} but didn't run` };
      if (!required.includes(name) && results[0]!.state !== "none") return { ok: false, runs, reason: `the plugin's check run in ${target.path} ran ${name}, which the approved commit doesn't define` };
    }
  }
  const failing = runs.filter((run) => run.state === "fail");
  if (failing.length > 0)
    return {
      ok: false,
      runs,
      reason: `the checks the plugin ran failed: ${failing.map((run) => `${run.name} exited ${run.exitCode}${run.exitCode === 124 ? " (timed out)" : ""}${failing.length === 1 && run.detail.length ? ` (${run.detail.at(-1)})` : ""}`).join(", ")}`,
    };
  return { ok: true, runs };
}

/** For the audit: one line per check, the repo named only when there are several. */
export function checkStates(runs: readonly CheckRun[]): { name: string; state: string }[] {
  const several = new Set(runs.map((run) => run.path)).size > 1;
  return runs.map((run) => ({ name: several ? `${run.path.split("/").at(-1)}:${run.name}` : run.name, state: run.state === "none" ? "none" : `${run.state} (exit ${run.exitCode})` }));
}
