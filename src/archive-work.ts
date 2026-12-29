// A task's unshipped work, archived before Clear all lets it go
// (docs/team/SPEC.md §5.14). Each repo's head is pushed to
// refs/archive/<task-id> on its own origin, which is never a branch, so no
// base branch moves, and then read back from origin: only a ref that's there,
// at that exact commit, counts. A checkout with anything uncommitted or
// untracked (boat_clean_tree) archives nothing, and its task is kept: an
// archive holds commits, never a working tree.
//
// Every git call goes through SAFE_GIT_FN (no hook of the checkout's runs,
// the push guard included), and nothing is forced: an archive already there
// at another commit that isn't an ancestor refuses the push, and the task is
// kept. No remote URL is read or recorded (one can carry a token); a repo is
// named by the owner/name the task records.
import { redactSecrets } from "./auto-checks.ts";
import { shellQuote } from "./providers/shell.ts";
import { CLEAN_TREE_FN, SAFE_GIT_FN } from "./review-heads.ts";

/** Where a task's archive lives on each of its repos' origin. Task ids are the plugin's own (t_1a2b3c4d); anything else is refused. */
export function archiveRef(taskId: string): string {
  if (!/^t_[A-Za-z0-9_-]{1,64}$/.test(taskId)) throw new Error(`Not a task id: ${taskId.slice(0, 80)}`);
  return `refs/archive/${taskId}`;
}

/** One checkout of the task: its folder, its base, and the repo it came from (owner/name; null: not known). */
export interface ArchiveTarget {
  path: string;
  baseBranch: string;
  repo: string | null;
}

/** One repo as archived: its branch and head, its commits not on the base, and its verified archive (null: nothing unshipped). */
export interface ArchivedRepo {
  path: string;
  repo: string | null;
  branch: string;
  head: string;
  /** Commits not on origin/<base> as last fetched; null when the base couldn't be read (archived anyway). */
  commits: number | null;
  /** The ref on origin, read back at `head`; null when the repo had nothing unshipped. */
  ref: string | null;
}

export type ArchiveOutcome =
  | { ok: true; repos: ArchivedRepo[] }
  /** Nothing to let go: `reason` is the card's line, in plain words. */
  | { ok: false; reason: string; dirty?: boolean };

/** The card's words for why a task was kept. */
export const KEPT_DIRTY = "It has changes that aren't committed, so it was kept. Commit them or throw them away in its chat first.";
export const KEPT_NO_CHECKOUT = "Harbormaster can't tell where its work is, so it was kept.";
export const KEPT_UNREADABLE = "Its work couldn't be read, so it was kept.";

/**
 * The script. Every checkout first, before anything is pushed: it must be
 * clean, and its head and branch are read. Then each one with commits not on
 * its base (or a base that can't be read) pushes its head's literal SHA to
 * the archive ref, and ls-remote must show that ref at that SHA.
 */
export function archiveScript(targets: readonly ArchiveTarget[], taskId: string): string {
  const ref = archiveRef(taskId);
  const each = (body: (target: ArchiveTarget, index: number) => string) => targets.map(body).join("\n");
  return `set -uo pipefail
export GIT_TERMINAL_PROMPT=0
export GIT_OPTIONAL_LOCKS=0
${SAFE_GIT_FN}
${CLEAN_TREE_FN}
fail() { echo "BOAT_ARCHIVE_ERROR $1 $2"; [ -n "\${3:-}" ] && printf '%s\\n' "$3" | tail -3 | sed 's/^/BOAT_ARCHIVE_DETAIL /'; exit 3; }
${each((target, index) => `cd ${shellQuote(target.path)} || fail ${index} missing
boat_clean_tree >/dev/null 2>&1 || fail ${index} dirty
HEAD_${index}=$(git rev-parse --verify HEAD 2>/dev/null) || fail ${index} head
BRANCH_${index}=$(git symbolic-ref --short -q HEAD 2>/dev/null || echo HEAD)
AHEAD_${index}=$(git rev-list --count ${shellQuote(`origin/${target.baseBranch}`)}..HEAD 2>/dev/null || echo unknown)`)}
${each((target, index) => `cd ${shellQuote(target.path)} || fail ${index} missing
if [ "$AHEAD_${index}" = "0" ]; then
  echo "BOAT_ARCHIVE_NONE ${index} $HEAD_${index} $BRANCH_${index}"
else
  OUT=$(git push --no-verify --quiet origin "$HEAD_${index}:${ref}" 2>&1) || fail ${index} push "$OUT"
  REMOTE=$(git ls-remote origin ${shellQuote(ref)} 2>&1) || fail ${index} verify "$REMOTE"
  AT=$(printf '%s\\n' "$REMOTE" | awk '$2 == "${ref}" { print $1 }')
  [ "$AT" = "$HEAD_${index}" ] || fail ${index} verify "origin has \${AT:-nothing} at ${ref}"
  echo "BOAT_ARCHIVED ${index} $HEAD_${index} $BRANCH_${index} $AHEAD_${index}"
fi`)}
echo "BOAT_ARCHIVE_DONE"
`;
}

const STEP: Record<string, string> = {
  missing: "its checkout is missing",
  head: "its head couldn't be read",
  push: "the push to its archive failed",
  verify: "its archive couldn't be read back",
};

/**
 * What the script said. Ok only with BOAT_ARCHIVE_DONE, exit 0, and exactly
 * one line per checkout, each archived (a ref read back at its head) or
 * with nothing unshipped; anything else archives nothing usable.
 */
export function parseArchive(stdout: string, exitCode: number, targets: readonly ArchiveTarget[], taskId: string): ArchiveOutcome {
  const failed = stdout.match(/^BOAT_ARCHIVE_ERROR (\d+) (\w+)$/m);
  if (failed) {
    const target = targets[Number(failed[1])];
    if (failed[2] === "dirty") return { ok: false, reason: KEPT_DIRTY, dirty: true };
    const detail = [...stdout.matchAll(/^BOAT_ARCHIVE_DETAIL (.*)$/gm)].map((m) => redactSecrets(m[1]!.trim())).filter(Boolean).at(-1);
    const where = targets.length > 1 && target ? ` in ${target.repo ?? target.path}` : "";
    const why = STEP[failed[2]!] ?? "the archive stopped";
    return { ok: false, reason: `Not archived${where}: ${why}${detail ? ` (${detail.slice(0, 160)})` : ""}. It was kept.` };
  }
  if (exitCode !== 0 || !/^BOAT_ARCHIVE_DONE$/m.test(stdout)) return { ok: false, reason: KEPT_UNREADABLE };
  const repos: ArchivedRepo[] = [];
  for (const [index, target] of targets.entries()) {
    const archived = [...stdout.matchAll(new RegExp(`^BOAT_ARCHIVED ${index} ([0-9a-f]{40,64}) (\\S+) (\\d+|unknown)$`, "gm"))];
    const none = [...stdout.matchAll(new RegExp(`^BOAT_ARCHIVE_NONE ${index} ([0-9a-f]{40,64}) (\\S+)$`, "gm"))];
    if (archived.length + none.length !== 1) return { ok: false, reason: KEPT_UNREADABLE };
    const line = archived[0] ?? none[0]!;
    const commits = archived[0] ? (line[3] === "unknown" ? null : Number(line[3])) : 0;
    repos.push({ path: target.path, repo: target.repo, branch: line[2]!, head: line[1]!, commits, ref: archived[0] ? archiveRef(taskId) : null });
  }
  return repos.length ? { ok: true, repos } : { ok: false, reason: KEPT_NO_CHECKOUT };
}

/** "acme/web: 3 commits on boat/x (abc1234), archived at refs/archive/t_1 on origin", for the task's history and the log. */
export function archiveLine(repo: ArchivedRepo): string {
  const name = repo.repo ?? repo.path;
  const head = repo.head.slice(0, 7);
  if (repo.ref === null) return `${name}: nothing unshipped on ${repo.branch} (${head})`;
  const commits = repo.commits === null ? "its commits" : `${repo.commits} commit${repo.commits === 1 ? "" : "s"}`;
  return `${name}: ${commits} on ${repo.branch} (${head}), archived at ${repo.ref} on origin`;
}
