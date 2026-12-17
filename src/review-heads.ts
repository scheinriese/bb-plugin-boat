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

/**
 * A turn started on approved work: its approval is on hold until the turn's
 * end finds the approved commits unchanged and records them again (a
 * "review-head" event after this one). Nothing ships or merges on it meanwhile.
 */
export const REVIEW_HOLD = "review-hold";

/** The task's approval is on hold: a turn started after its head was recorded, and its end hasn't recorded it again. */
export function approvalOnHold(store: { latestEventOf(taskId: string, kinds: readonly string[]): { kind: string } | null }, taskId: string): boolean {
  return store.latestEventOf(taskId, ["review-head", REVIEW_HOLD])?.kind === REVIEW_HOLD;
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
