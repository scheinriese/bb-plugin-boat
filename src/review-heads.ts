// Each repository's head in a task's sandbox, read by the plugin (never
// reported by an agent): for a Team ship grant's binding (src/team/consent.ts)
// and for the head an independent review approved (BoatService.settleReview).
import type { RepoHead } from "../contract-team.ts";
import { shellQuote } from "./providers/shell.ts";

export interface HeadTarget { path: string; baseBranch: string }

/**
 * A head as read now. Only when the read asked for the tree (`tree`):
 * `dirty`, whether the checkout has uncommitted or untracked files, absent
 * when it couldn't be read (count it as changed); and `behind`, how many
 * commits of the base the head doesn't have (0: the base is an ancestor of
 * the head, so a pinned push of it is a fast-forward).
 */
export type HeadRead = RepoHead & { dirty?: boolean; behind?: number };

/**
 * Read-only in the checkout: HEAD, the base as last fetched, the branch and
 * the commit count. `fetch` first brings origin/<base> up to date (auto
 * delivery compares the base GitHub has now, src/auto-ship.ts). `tree` also
 * counts the base's commits the head doesn't have, and says whether the
 * checkout is clean (no uncommitted or untracked files, with no fsmonitor
 * hook answering for git); a status git can't read prints nothing, so that
 * state stays unknown.
 */
export function headsScript(targets: readonly HeadTarget[], options: { fetch?: boolean; tree?: boolean } = {}): string {
  return `set -eu\nexport GIT_TERMINAL_PROMPT=0\nexport GIT_OPTIONAL_LOCKS=0\n${targets.map((target, index) => {
    const base = shellQuote(`origin/${target.baseBranch}`);
    return `cd ${shellQuote(target.path)}
${options.fetch ? `git fetch --quiet origin ${shellQuote(target.baseBranch)}\n` : ""}HEAD_SHA=$(git rev-parse --verify HEAD)
BASE_SHA=$(git rev-parse --verify ${base})
BRANCH=$(git symbolic-ref --short HEAD)
COUNT=$(git rev-list --count "$BASE_SHA..$HEAD_SHA")
printf 'BOAT_HEAD ${index} %s %s %s %s\\n' "$HEAD_SHA" "$BASE_SHA" "$BRANCH" "$COUNT"${options.tree ? `
BEHIND=$(git rev-list --count "$HEAD_SHA..$BASE_SHA")
printf 'BOAT_BEHIND ${index} %s\\n' "$BEHIND"
if TREE=$(git -c core.fsmonitor=false status --porcelain --untracked-files=all 2>/dev/null); then
  if [ -z "$TREE" ]; then printf 'BOAT_TREE ${index} clean\\n'; else printf 'BOAT_TREE ${index} dirty\\n'; fi
fi` : ""}`;
  }).join("\n")}\n`;
}

/** Every target's head, in order, or null when any line is missing or malformed. Each tree's state when the read printed it. */
export function parseHeads(stdout: string, targets: readonly HeadTarget[]): HeadRead[] | null {
  const heads: HeadRead[] = [];
  for (const [index, target] of targets.entries()) {
    const match = new RegExp(`^BOAT_HEAD ${index} ([a-f0-9]{40,64}) ([a-f0-9]{40,64}) (\\S+) (\\d+)$`, "m").exec(stdout);
    if (!match || !Number.isSafeInteger(Number(match[4]))) return null;
    // Exactly one line per checkout: a second one (something else in the sandbox printing) leaves it unknown.
    const trees = [...stdout.matchAll(new RegExp(`^BOAT_TREE ${index} (\\S+)$`, "gm"))].map((line) => line[1]);
    const tree = trees.length === 1 && (trees[0] === "clean" || trees[0] === "dirty") ? trees[0] : null;
    const behinds = [...stdout.matchAll(new RegExp(`^BOAT_BEHIND ${index} (\\S+)$`, "gm"))].map((line) => line[1]);
    const behind = behinds.length === 1 && /^\d+$/.test(behinds[0]!) && Number.isSafeInteger(Number(behinds[0])) ? Number(behinds[0]) : null;
    heads.push({
      path: target.path, head: match[1]!, base: match[2]!, branch: match[3]!, commits: Number(match[4]),
      ...(tree ? { dirty: tree === "dirty" } : {}), ...(behind !== null ? { behind } : {}),
    });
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
