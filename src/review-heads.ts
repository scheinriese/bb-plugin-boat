// Each repository's head in a task's sandbox, read by the plugin (never
// reported by an agent): for a Team ship grant's binding (src/team/consent.ts)
// and for the head an independent review approved (BoatService.settleReview).
import type { RepoHead } from "../contract-team.ts";
import { shellQuote } from "./providers/shell.ts";

export interface HeadTarget { path: string; baseBranch: string }

/**
 * Read-only in the checkout: HEAD, the base as last fetched, the branch and
 * the commit count. `fetch` first brings origin/<base> up to date (auto
 * delivery compares the base GitHub has now, src/auto-ship.ts).
 */
export function headsScript(targets: readonly HeadTarget[], options: { fetch?: boolean } = {}): string {
  return `set -eu\nexport GIT_TERMINAL_PROMPT=0\nexport GIT_OPTIONAL_LOCKS=0\n${targets.map((target, index) => {
    const base = shellQuote(`origin/${target.baseBranch}`);
    return `cd ${shellQuote(target.path)}
${options.fetch ? `git fetch --quiet origin ${shellQuote(target.baseBranch)}\n` : ""}HEAD_SHA=$(git rev-parse --verify HEAD)
BASE_SHA=$(git rev-parse --verify ${base})
BRANCH=$(git symbolic-ref --short HEAD)
COUNT=$(git rev-list --count "$BASE_SHA..$HEAD_SHA")
printf 'BOAT_HEAD ${index} %s %s %s %s\\n' "$HEAD_SHA" "$BASE_SHA" "$BRANCH" "$COUNT"`;
  }).join("\n")}\n`;
}

/** Every target's head, in order, or null when any line is missing or malformed. */
export function parseHeads(stdout: string, targets: readonly HeadTarget[]): RepoHead[] | null {
  const heads: RepoHead[] = [];
  for (const [index, target] of targets.entries()) {
    const match = new RegExp(`^BOAT_HEAD ${index} ([a-f0-9]{40,64}) ([a-f0-9]{40,64}) (\\S+) (\\d+)$`, "m").exec(stdout);
    if (!match || !Number.isSafeInteger(Number(match[4]))) return null;
    heads.push({ path: target.path, head: match[1]!, base: match[2]!, branch: match[3]!, commits: Number(match[4]) });
  }
  return heads.length > 0 ? heads : null;
}

/** Same commits on the same branches and the same base, for auto delivery's strict rule. */
export function sameHeadsAndBase(a: readonly RepoHead[], b: readonly RepoHead[]): boolean {
  return sameHeads(a, b) && a.every((repo) => b.some((other) => other.path === repo.path && other.base === repo.base));
}

/** Same commits on the same branches. The base may move: the ship rebases onto the latest base. */
export function sameHeads(a: readonly Pick<RepoHead, "path" | "head" | "branch">[], b: readonly Pick<RepoHead, "path" | "head" | "branch">[]): boolean {
  return a.length === b.length && a.every((repo) => b.some((other) => other.path === repo.path && other.head === repo.head && other.branch === repo.branch));
}

export const shortSha = (sha: string) => sha.slice(0, 7);

/**
 * The exact work in one repository of a task's sandbox, as the plugin read
 * it: HEAD, and `work`, a digest of everything a discard would throw away
 * (the branch HEAD is on, every local branch, tag and stash, `git status`
 * with untracked files, and the content of every modified or untracked
 * file). Ignored files (build output, node_modules) aren't in it.
 */
export interface WorkSnapshot {
  path: string;
  head: string;
  work: string;
}

/**
 * Read-only: prints `BOAT_WORK <i> <head> <digest>` per repo, or
 * `BOAT_WORK <i> x x` when that repo can't be read. Nothing is written: no
 * index refresh (GIT_OPTIONAL_LOCKS=0), no objects (hash-object without -w).
 */
export function workScript(targets: readonly Pick<HeadTarget, "path">[]): string {
  return `export GIT_TERMINAL_PROMPT=0
export GIT_OPTIONAL_LOCKS=0
export GIT_NO_REPLACE_OBJECTS=1
set -o pipefail
boat_work() {
  set -e
  git symbolic-ref -q HEAD || echo detached
  git rev-parse --verify HEAD
  git for-each-ref --format='%(objectname) %(refname)' refs/heads refs/tags refs/stash
  git status --porcelain=v2 --untracked-files=all -z | tr '\\0' '\\n'
  git ls-files -z --modified --others --exclude-standard | while IFS= read -r -d '' f; do
    if [ -f "$f" ] || [ -L "$f" ]; then printf '%s %s\\n' "$(git hash-object --no-filters -- "$f")" "$f"; else printf 'gone %s\\n' "$f"; fi
  done
}
${targets.map((target, index) => `( cd ${shellQuote(target.path)} && HEAD_SHA=$(git rev-parse --verify HEAD) && DIGEST=$(boat_work | git hash-object --stdin) && printf 'BOAT_WORK ${index} %s %s\\n' "$HEAD_SHA" "$DIGEST" ) 2>/dev/null || echo "BOAT_WORK ${index} x x"`).join("\n")}
`;
}

/** Every target's work, in order, or null when any repo couldn't be read. */
export function parseWork(stdout: string, targets: readonly Pick<HeadTarget, "path">[]): WorkSnapshot[] | null {
  const work: WorkSnapshot[] = [];
  for (const [index, target] of targets.entries()) {
    const match = new RegExp(`^BOAT_WORK ${index} ([a-f0-9]{40,64}) ([a-f0-9]{40,64})$`, "m").exec(stdout);
    if (!match) return null;
    work.push({ path: target.path, head: match[1]!, work: match[2]! });
  }
  return work;
}

/** The same work in the same repos: every head and digest equal. */
export function sameWork(a: readonly WorkSnapshot[], b: readonly WorkSnapshot[]): boolean {
  return a.length === b.length && a.every((repo) => b.some((other) => other.path === repo.path && other.head === repo.head && other.work === repo.work));
}
