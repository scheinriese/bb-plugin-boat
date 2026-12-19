// Each repository's head in a task's sandbox, read by the plugin (never
// reported by an agent): for a Team ship grant's binding (src/team/consent.ts)
// and for the head an independent review approved (BoatService.settleReview).
import type { RepoHead } from "../contract-team.ts";
import { shellQuote } from "./providers/shell.ts";
import type { ShipPin } from "./providers/types.ts";
import type { Task } from "./store.ts";

export interface HeadTarget { path: string; baseBranch: string }

/**
 * A shell function that shadows git for every git call of the heads read and
 * the ship script (src/sandbox-repos.ts shipScript), so nothing a checkout
 * controls runs through those calls: no hooks (core.hooksPath=/dev/null, so a
 * reference-transaction or post-checkout hook never runs during a fetch, a
 * rebase or the push), no fsmonitor, no automatic gc or maintenance, no
 * replace refs or grafts (nor git's hint about the graft file), no signing
 * or signature check, no ext:: transport, no submodule recursion and no tags
 * pushed along; paths are printed as they are. Every git call in those
 * scripts is a plain `git`; `command git` is only here.
 */
export const SAFE_GIT_FN = `git() { GIT_GRAFT_FILE=/dev/null command git -c core.hooksPath=/dev/null -c core.fsmonitor=false -c maintenance.auto=false -c gc.auto=0 -c core.useReplaceRefs=false -c advice.graftFileDeprecated=false -c core.quotePath=false -c log.showSignature=false -c commit.gpgSign=false -c push.gpgSign=false -c protocol.ext.allow=never -c fetch.recurseSubmodules=false -c push.recurseSubmodules=no -c push.followTags=false "$@"; }`;

/**
 * A shell function, boat_clean_tree (after SAFE_GIT_FN): whether the
 * checkout in the current folder is clean, read so the usual ways to hide a
 * change from git status don't. It runs git status (untracked files
 * included, submodules too) with git's environment variables unset and with
 * no fsmonitor, untracked cache, global excludes or attributes file, case
 * folding, line-ending, file-mode or stat shortcut, and git pointed at this
 * folder whatever core.worktree says. It fails closed, read before git
 * status runs, on an index entry git is told to skip (skip-worktree, or
 * assume-unchanged: `git ls-files -v` tags S or lowercase), exclude or
 * attributes rules of the checkout's own (info/exclude, info/attributes) and
 * a filter driver in its own config or its worktree's (which git status
 * would run); then on a .gitignore or .gitattributes git doesn't track and
 * ignores, unless the folder it's in has no tracked files (an installed
 * package's, as in node_modules/<package>/.gitattributes, or a venv's own
 * .gitignore of "*"). Prints what it found; exits non-zero when the tree
 * isn't clean or can't be read. For the untouched rule (leftUntouched) and
 * an untouched repo's checks in the ship script.
 */
export const CLEAN_TREE_FN = `boat_clean_tree() (
  unset GIT_DIR GIT_WORK_TREE GIT_INDEX_FILE GIT_COMMON_DIR GIT_OBJECT_DIRECTORY GIT_ALTERNATE_OBJECT_DIRECTORIES GIT_NAMESPACE GIT_CONFIG GIT_CONFIG_PARAMETERS GIT_CONFIG_COUNT
  set -- --work-tree="$PWD" -c core.fsmonitor=false -c core.untrackedCache=false -c status.showUntrackedFiles=all -c diff.ignoreSubmodules=none -c core.excludesFile=/dev/null -c core.attributesFile=/dev/null -c core.ignoreCase=false -c core.precomposeUnicode=false -c core.autocrlf=false -c core.fileMode=true -c core.symlinks=true -c core.ignoreStat=false -c core.checkStat=default -c core.trustctime=true
  FLAGS=$(git "$@" ls-files -v 2>/dev/null) || { echo "git ls-files failed"; exit 1; }
  HIDDEN=$(printf '%s\\n' "$FLAGS" | grep -m 3 '^[a-zS] ' || true)
  [ -z "$HIDDEN" ] || { echo "files git is told to skip (skip-worktree or assume-unchanged)"; printf '%s\\n' "$HIDDEN"; exit 1; }
  for RULES in info/exclude info/attributes; do
    FILE=$(git rev-parse --git-path "$RULES") || { echo "git couldn't find $RULES"; exit 1; }
    if [ -s "$FILE" ] && grep -v -e '^[[:space:]]*$' -e '^#' "$FILE" >/dev/null 2>&1; then echo "the checkout's own $RULES has rules"; exit 1; fi
  done
  for NAME in config config.worktree; do
    FILE=$(git rev-parse --git-path "$NAME") || { echo "git couldn't find its $NAME"; exit 1; }
    [ -e "$FILE" ] || continue
    RC=0; git config --file "$FILE" --includes --get-regexp '^filter[.]' >/dev/null 2>&1 || RC=$?
    case $RC in (0) echo "the checkout's own config has a filter driver"; exit 1 ;; (1) ;; (*) echo "git couldn't read the checkout's own config"; exit 1 ;; esac
  done
  OUT=$(git "$@" status --porcelain --untracked-files=all --ignore-submodules=none 2>/dev/null) || { echo "git status failed"; exit 1; }
  [ -z "$OUT" ] || { printf '%s\\n' "$OUT"; exit 1; }
  IGNORED=$(git "$@" ls-files --others --ignored --exclude-standard -- ':(glob)**/.gitignore' ':(glob)**/.gitattributes' 2>/dev/null) || { echo "git ls-files failed"; exit 1; }
  [ -n "$IGNORED" ] || exit 0
  # Fine in a folder with no tracked files (its top folder first, once: node_modules); anywhere else it could hide a change.
  NL='
'
  printf '%s\\n' "$IGNORED" | {
    EMPTY=$NL
    while IFS= read -r FOUND; do
      case "$FOUND" in
        (\\"*) ;;
        (*/*)
          TOP=\${FOUND%%/*}
          case "$EMPTY" in (*"$NL$TOP$NL"*) continue ;; esac
          RC=0; git "$@" ls-files --error-unmatch -- ":(literal)$TOP" >/dev/null 2>&1 || RC=$?
          case $RC in (1) EMPTY="$EMPTY$TOP$NL"; continue ;; (0) ;; (*) echo "git ls-files failed"; exit 1 ;; esac
          RC=0; git "$@" ls-files --error-unmatch -- ":(literal)\${FOUND%/*}" >/dev/null 2>&1 || RC=$?
          case $RC in (1) continue ;; (0) ;; (*) echo "git ls-files failed"; exit 1 ;; esac ;;
      esac
      echo "a .gitignore or .gitattributes git doesn't track, in a folder with tracked files"; printf '%s\\n' "$FOUND"; exit 1
    done
  } || exit 1
)`;

/** The refspec a ship's fetch of the base uses: always into origin/<base>, whatever the checkout's own fetch config maps. */
export function fetchBase(baseBranch: string): string {
  return shellQuote(`+refs/heads/${baseBranch}:refs/remotes/origin/${baseBranch}`);
}

/**
 * A head as read now. Only when the read asked for the tree (`tree`):
 * `dirty`, whether the checkout has uncommitted or untracked files or
 * anything that could hide one (boat_clean_tree in CLEAN_TREE_FN; a tree it couldn't read is
 * dirty), absent when there's no answer (count it as changed); and `behind`, how many
 * commits of the base the head doesn't have (0: the base is an ancestor of
 * the head, so a pinned push of it is a fast-forward).
 */
export type HeadRead = RepoHead & { dirty?: boolean; behind?: number };

/**
 * Read-only in the checkout: HEAD, the base as last fetched, the branch and
 * the commit count. `fetch` first brings origin/<base> up to date (auto
 * delivery compares the base GitHub has now, src/auto-ship.ts). `tree` also
 * counts the base's commits the head doesn't have, and says whether the
 * checkout is clean (boat_clean_tree: dirty when anything could hide a change,
 * or when it can't be read).
 */
export function headsScript(targets: readonly HeadTarget[], options: { fetch?: boolean; tree?: boolean } = {}): string {
  return `set -eu\nexport GIT_TERMINAL_PROMPT=0\nexport GIT_OPTIONAL_LOCKS=0\n${SAFE_GIT_FN}\n${options.tree ? `${CLEAN_TREE_FN}\n` : ""}${targets.map((target, index) => {
    const base = shellQuote(`origin/${target.baseBranch}`);
    return `cd ${shellQuote(target.path)}
${options.fetch ? `git fetch --quiet origin ${fetchBase(target.baseBranch)}\n` : ""}HEAD_SHA=$(git rev-parse --verify HEAD)
BASE_SHA=$(git rev-parse --verify ${base})
BRANCH=$(git symbolic-ref --short HEAD)
COUNT=$(git rev-list --count "$BASE_SHA..$HEAD_SHA")
printf 'BOAT_HEAD ${index} %s %s %s %s\\n' "$HEAD_SHA" "$BASE_SHA" "$BRANCH" "$COUNT"${options.tree ? `
BEHIND=$(git rev-list --count "$HEAD_SHA..$BASE_SHA")
printf 'BOAT_BEHIND ${index} %s\\n' "$BEHIND"
if boat_clean_tree >/dev/null 2>&1; then printf 'BOAT_TREE ${index} clean\\n'; else printf 'BOAT_TREE ${index} dirty\\n'; fi` : ""}`;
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

type CheckoutsOf = Pick<Task, "repo" | "repoPath" | "baseBranch" | "extraRepos">;

/**
 * A checkout of the task, as a ship names it: the repo it was cloned from
 * (owner/name, as the task records it: never a remote URL, which can carry a
 * token), else its folder's name; the branch it lands on; whether it's the
 * task's own repo (the one it ships); and whether the task lists it at all.
 */
export interface Checkout { path: string; name: string; baseBranch: string | null; own: boolean; known: boolean }

export function checkoutOf(task: CheckoutsOf, path: string): Checkout {
  const folder = path.replace(/\/+$/, "").split("/").at(-1) || path;
  if (path === task.repoPath) return { path, name: task.repo ?? folder, baseBranch: task.baseBranch, own: true, known: true };
  const extra = task.extraRepos.find((entry) => entry.path === path);
  return { path, name: extra?.repo || folder, baseBranch: extra?.baseBranch ?? null, own: false, known: extra !== undefined };
}

/**
 * The task left this checkout untouched, as read right before a ship: it's
 * another repo the task lists (never its own), with no commits on top of its
 * base when approved nor now, and a clean tree now. Anything that can't be
 * told (no count, no tree state) counts as touched. An untouched checkout
 * pushes nothing (ShipPin.untouched), whatever its base did.
 */
export function leftUntouched(task: CheckoutsOf, approved: RepoHead, now: HeadRead): boolean {
  const checkout = checkoutOf(task, approved.path);
  const none = (commits: unknown) => Number.isSafeInteger(commits) && commits === 0;
  return !checkout.own && checkout.known && none(approved.commits) && none(now.commits) && now.dirty === false;
}

/** "acme/docs main", for messages. */
export function checkoutLabel(checkout: Checkout): string {
  return `${checkout.name} ${checkout.baseBranch ?? "base"}`;
}

/** The note a ship records for an untouched checkout whose base moved: `since` says since when, and from where to where. */
export function untouchedNote(checkout: Checkout, since: string): string {
  return `${checkoutLabel(checkout)} moved ${since}; the task didn't change ${checkout.name}, so it didn't block the ship`;
}

/** What a refusal over a moved base tells the task to do: rebase the repo that moved (named when it isn't the task's own), then `after`. */
export function movedHint(moved: Checkout, after: string): string {
  return `Have the task rebase ${moved.own ? "" : `${moved.name} `}onto the latest ${moved.baseBranch ?? "base"}, then ${after}`;
}

/** A ship's record of its notes, one sentence each; null for none. Each starts with the repo's name, as it's spelled. */
export function shipNote(notes: readonly string[]): string | null {
  if (notes.length === 0) return null;
  const text = notes.map((note) => `${note}.`).join(" ");
  return text.length > 600 ? `${text.slice(0, 599)}…` : text;
}

/**
 * The pinned push: each approved head onto `base` (its reviewed base, or null:
 * any base it descends from), except an untouched checkout, which pushes
 * nothing (ShipPin.untouched).
 */
export function pinsFor(heads: readonly Pick<RepoHead, "path" | "head" | "base">[], untouched: readonly string[], base: "reviewed" | null): ShipPin[] {
  return heads.map((repo) => ({ path: repo.path, head: repo.head, base: base === "reviewed" ? repo.base : null, ...(untouched.includes(repo.path) ? { untouched: true as const } : {}) }));
}

/**
 * A ship pinned to approved heads with no base (the owner's OK in the task's
 * chat, a Team grant), against the heads read now with a fetch and the tree:
 * the checkouts the task left untouched (they push nothing, wherever their
 * base moved), a note for each one whose base moved, and why it can't ship
 * when a checkout the task did touch is behind its fetched base (its pinned
 * push would refuse as diverged), naming the repo. The heads must be the
 * approved ones (sameHeads) already.
 */
export function approvedCheck(task: CheckoutsOf, approved: readonly RepoHead[], now: readonly HeadRead[]): { why: string | null; moved: Checkout | null; untouched: string[]; notes: string[] } {
  const untouched: string[] = [];
  const notes: string[] = [];
  for (const repo of approved) {
    const current = now.find((other) => other.path === repo.path);
    if (!current) continue;
    const checkout = checkoutOf(task, repo.path);
    if (leftUntouched(task, repo, current)) {
      untouched.push(repo.path);
      if (current.base !== repo.base) notes.push(untouchedNote(checkout, `since it was approved (approved on ${shortSha(repo.base)}, now ${shortSha(current.base)})`));
      continue;
    }
    if (current.behind !== undefined && current.behind > 0)
      return { why: `${checkoutLabel(checkout)} moved past the approved commit ${shortSha(repo.head)} (now ${shortSha(current.base)}), and an approved ship pushes exactly that commit, never a rebased one`, moved: checkout, untouched: [], notes: [] };
  }
  return { why: null, moved: null, untouched, notes };
}
