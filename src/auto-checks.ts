// The checks an automatic ship needs (push projects), run by the plugin
// itself in the task's sandbox at the pinned commit (docs/team/SPEC.md §5.12).
// No agent's words count: the plugin confirms HEAD is the pinned commit and
// the tree is clean, runs `npm test`, and runs `npm run typecheck` and
// `npm run build` when package.json defines them, recording each exit code.
// A check is "none" only when the plugin itself finds no such script; tests
// must have one. Anything that keeps a check from running refuses the ship.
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

/** The script: per repo, HEAD and a clean tree, then each check, then HEAD again. */
export function checksScript(targets: readonly CheckTarget[]): string {
  const hasScript = `node -e 'const s=(JSON.parse(require("fs").readFileSync("package.json","utf8")).scripts||{})[process.argv[1]];process.exit(typeof s==="string"&&s.trim()?0:1)'`;
  return `set -uo pipefail
export CI=1 GIT_TERMINAL_PROMPT=0
fail() { echo "BOAT_CHECK_ERROR $1 $2"; [ -n "\${3:-}" ] && printf '%s\\n' "$3" | tail -5 | sed 's/^/BOAT_CHECK_DETAIL /'; exit 3; }
command -v node >/dev/null 2>&1 || fail - nonode
command -v npm >/dev/null 2>&1 || fail - nonpm
LIMIT=""
command -v timeout >/dev/null 2>&1 && LIMIT="timeout ${CHECK_LIMIT_SECONDS}"
LOG=$(mktemp)
${targets
  .map(
    (target, index) => `cd ${shellQuote(target.path)} || fail ${index} missing
[ "$(git rev-parse HEAD)" = ${shellQuote(target.head)} ] || fail ${index} head "$(git rev-parse HEAD)"
DIRTY=$(git status --porcelain)
[ -z "$DIRTY" ] || fail ${index} dirty "$DIRTY"
[ -f package.json ] || fail ${index} nopackage
node -e 'JSON.parse(require("fs").readFileSync("package.json","utf8"))' >/dev/null 2>&1 || fail ${index} badpackage
for NAME in ${AUTO_CHECKS.join(" ")}; do
  if ${hasScript} "$NAME" 2>/dev/null; then
    $LIMIT npm run --silent "$NAME" >"$LOG" 2>&1
    CODE=$?
    echo "BOAT_CHECK ${index} $NAME $CODE"
    [ "$CODE" = 0 ] || tail -5 "$LOG" | sed "s/^/BOAT_CHECK_OUT ${index} $NAME /"
  else
    echo "BOAT_CHECK ${index} $NAME none"
  fi
done
[ "$(git rev-parse HEAD)" = ${shellQuote(target.head)} ] || fail ${index} head "$(git rev-parse HEAD)"`,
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
  nopackage: "it has no package.json, so the plugin has no test script to run",
  badpackage: "its package.json can't be read",
};

/** What the run showed, and whether the ship may go on: tests pass, typecheck and build pass or don't exist. */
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
  for (const target of targets) {
    for (const name of AUTO_CHECKS) {
      if (!runs.some((run) => run.path === target.path && run.name === name)) return { ok: false, runs, reason: `the plugin's check run in ${target.path} has no result for ${name}` };
    }
  }
  const noTests = runs.find((run) => run.name === "test" && run.state === "none");
  if (noTests) return { ok: false, runs, reason: `${noTests.path} has no test script, and an automatic ship needs a passing test run` };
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
