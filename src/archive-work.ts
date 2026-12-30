// A task's work, archived before Clear all lets it go (docs/team/SPEC.md
// §5.14), as a private git bundle on the bb machine. Nothing is pushed, so
// nothing in the work (a secret in a commit, say) leaves the owner's own
// machines.
//
// In the sandbox, every checkout must be clean first (boat_clean_tree:
// anything uncommitted or untracked keeps the task; a bundle holds commits,
// never a working tree) and have an origin. Then each repo fetches origin's
// branches (no origin, or no access, keeps the task: the cached tracking
// refs are never trusted) and lists its local refs: every branch, tag and
// other ref outside refs/remotes, HEAD, and each stash entry (stash@{0},
// stash@{1}, …). Those go into a throwaway bare repo that borrows the
// checkout's objects (the checkout's own refs never change), and
// `git bundle create --all --not <origin's branches as just fetched>` writes
// everything origin doesn't have. A blobless checkout (the plugin clones
// with --filter=blob:none) lacks the blobs of origin's history, and needs
// none: those commits are on origin, and the bundle names them as its
// prerequisites. `git bundle verify` runs there, where those prerequisites
// are; and each ref must be in the bundle at its exact commit, or be a
// commit on origin's branches as just fetched. Anything else archives
// nothing.
//
// On the bb machine, the bundle is copied out in chunks (base64 through
// exec), written with mode 0600 under the plugin's own data folder (never
// in a repo), and checked again: its size and SHA-256 must be the bytes the
// sandbox verified, and `git bundle list-heads` must list every ref the
// sandbox put in it at the same commit. The refs also make the fingerprint
// the sandbox read: what Clear all reads again right before it lets go, so
// a commit or a stash made since is never lost.
//
// Each archive also writes a restore file there (mode 0600): every repo's
// exact refs, HEAD, branch and bundle. Only it (and the bundles) keep the
// names git gave exactly.
//
// Failures are fixed codes with fixed words (ARCHIVE_FAILURES): no git
// output, remote URL, path or token ever reaches a card, a log or the
// manifest. Names git gave (branches, tags, refs) reach the task's history,
// the log and the manifest only through safeGitName. Repos are named by the
// owner/name the task records.
import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import { chmod, mkdir, open, rename, rm } from "node:fs/promises";
import { join } from "node:path";
import { redactSecrets } from "./auto-checks.ts";
import { shellQuote } from "./providers/shell.ts";
import { CLEAN_TREE_FN, SAFE_GIT_FN } from "./review-heads.ts";

/** Bytes per chunk copied out of the sandbox (base64 in one exec). */
export const ARCHIVE_CHUNK_BYTES = 4 * 1024 * 1024;
/** A bigger bundle in one repo keeps the task: copying it out would take too long. */
export const ARCHIVE_MAX_BYTES = 256 * 1024 * 1024;

/** Task ids are the plugin's own (t_1a2b3c4d); anything else is refused before it reaches a script or a file name. */
export function archiveTaskId(taskId: string): string {
  if (!/^t_[A-Za-z0-9_-]{1,64}$/.test(taskId)) throw new Error("Not a task id");
  return taskId;
}

/** Why a task's work wasn't archived (or let go): a fixed code, for the log and the manifest. */
export type ArchiveFailure =
  | "uncommitted-changes"
  | "no-origin"
  | "no-access-to-origin"
  | "archive-verification-failed"
  | "archive-copy-failed"
  | "archive-too-large"
  | "no-archive-storage"
  | "no-checkout"
  | "sandbox-unreachable"
  | "sandbox-gone"
  | "sandbox-asleep"
  | "sandbox-changed"
  | "work-changed"
  | "work-unreadable"
  | "has-submodule"
  | "submodule-check-failed";

/** The card's words for each code: fixed, so nothing from git or the sandbox shows. */
export const ARCHIVE_FAILURES: Record<ArchiveFailure, string> = {
  "uncommitted-changes": "It has changes that aren't committed, so it was kept. Commit them or throw them away in its chat first.",
  "no-origin": "One of its repos has no origin, so it was kept.",
  "no-access-to-origin": "Its repo's origin couldn't be reached from the sandbox, so it was kept.",
  "archive-verification-failed": "Its archive couldn't be verified, so it was kept.",
  "archive-copy-failed": "Its archive couldn't be copied out of the sandbox, so it was kept.",
  "archive-too-large": "Its unshipped work is too large to archive, so it was kept.",
  "no-archive-storage": "Harbormaster has nowhere to keep its archive, so it was kept.",
  "no-checkout": "Harbormaster can't tell where its work is, so it was kept.",
  "sandbox-unreachable": "Its sandbox couldn't be reached, so it was kept.",
  "sandbox-gone": "Its sandbox is gone, so it was kept.",
  "sandbox-asleep": "Its sandbox didn't wake, so it was kept.",
  "sandbox-changed": "Its sandbox changed after it was archived, so it was kept.",
  "work-changed": "Its work changed after it was archived, so it was kept.",
  "work-unreadable": "Its work couldn't be read, so it was kept.",
  "has-submodule": "It has a submodule, so it was skipped. Let it go by hand.",
  "submodule-check-failed": "Its repos couldn't be checked for submodules, so it was skipped. Let it go by hand.",
};
/**
 * Codes Clear all counts as skipped, not kept: a task it doesn't take at all
 * (a submodule's commits live in a repo of their own, which no archive here
 * holds), whatever the owner does in its chat.
 */
export const ARCHIVE_SKIPS: ReadonlySet<ArchiveFailure> = new Set(["has-submodule", "submodule-check-failed"]);
export const KEPT_DIRTY = ARCHIVE_FAILURES["uncommitted-changes"];
export const KEPT_NO_CHECKOUT = ARCHIVE_FAILURES["no-checkout"];
export const isArchiveFailure = (code: unknown): code is ArchiveFailure => typeof code === "string" && Object.hasOwn(ARCHIVE_FAILURES, code);

/** One checkout of the task: its folder, and the repo it came from (owner/name; null: not known). */
export interface ArchiveTarget {
  path: string;
  repo: string | null;
}

/** One local ref as archived: in the bundle, or a commit on origin's branches as fetched just then. */
export interface ArchivedRef {
  /** refs/heads/…, refs/tags/…, refs/stash; HEAD is refs/boat-archive/head, stash@{n} refs/boat-archive/stash/<n>. */
  name: string;
  sha: string;
  where: "bundle" | "origin";
}

/** One repo as archived. */
export interface ArchivedRepo {
  path: string;
  repo: string | null;
  /** Its branch (HEAD: detached). */
  branch: string;
  /** Its HEAD (null: no commit yet). */
  head: string | null;
  /** sha256 of its local refs, HEAD and stash entries as read (inventoryText): Clear all reads it again before it lets go. */
  fingerprint: string;
  refs: ArchivedRef[];
  /** The bundle on this machine; null when origin has every ref already. */
  bundle: { file: string; sha256: string; bytes: number } | null;
  /** The archive's restore file on this machine (mode 0600): the exact refs, HEAD, branch and bundle of each repo. */
  restore: string;
}

export type ArchiveOutcome =
  | { ok: true; repos: ArchivedRepo[] }
  /** Nothing to let go: `reason` is the card's line (ARCHIVE_FAILURES[code]). */
  | { ok: false; code: ArchiveFailure; reason: string };

export const archiveFailed = (code: ArchiveFailure): { ok: false; code: ArchiveFailure; reason: string } => ({ ok: false, code, reason: ARCHIVE_FAILURES[code] });

/** The longest name from git (a branch, tag or ref) the task's history, the log or the manifest shows. */
export const GIT_NAME_MAX = 100;
const LINK = /\b[a-z][a-z0-9+.-]*:\/\/\S*/gi;
const EMAIL = /[a-z0-9._%+-]+@[a-z0-9-]+(?:\.[a-z0-9-]+)+/gi;
const AT_PART = /[^\s/]*@[^\s/]*/g;
const HOST = /\b(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+(?:com|org|net|io|dev|app|ai|co|gg|me|sh|xyz|info|biz|edu|gov|cloud|site|tech|page|so|ly|us|uk|de|eu|fr|ch|nl|se|jp|in|ca|au)\b(?:\/\S*)?/gi;
/**
 * A name git gave (a branch, a tag, any ref) as the task's history, the
 * plugin log and the manifest show it: the plugin's redaction rules for
 * credentials (redactSecrets), then no email, no link (a ref name can't hold
 * `scheme://`, as git refuses `:`, but it can hold a host and a path), no
 * other part with an `@` in it, no control character, and at most `max`
 * characters. The exact names stay in the archive's restore file and bundle.
 */
export function safeGitName(name: string, max = GIT_NAME_MAX): string {
  const shown = redactSecrets(name.replace(/[\u0000-\u001f\u007f]/g, "?"))
    .replace(LINK, "[link]")
    .replace(EMAIL, "[email]")
    .replace(AT_PART, "[hidden]")
    .replace(HOST, "[link]");
  return shown.length > max ? `${shown.slice(0, max - 1)}…` : shown;
}
/** What the history, the log and the manifest show of an archived repo: every name from git through safeGitName. */
export function shownArchive(repo: ArchivedRepo): Pick<ArchivedRepo, "repo" | "path" | "branch" | "refs"> {
  return {
    repo: repo.repo === null ? null : safeGitName(repo.repo),
    path: safeGitName(repo.path, 200),
    branch: safeGitName(repo.branch),
    refs: repo.refs.map((ref) => ({ ...ref, name: safeGitName(ref.name) })),
  };
}

/** Run a script in the task's sandbox. */
export type ArchiveExec = (script: string, timeoutMs: number) => Promise<{ stdout: string; exitCode: number | null }>;
/** git on this machine: exit code and stdout (stderr is never read). */
export type LocalGit = (args: string[], cwd?: string) => Promise<{ code: number; stdout: string }>;

const stage = (taskId: string) => `"$HOME"/${shellQuote(`.boat-archive/${archiveTaskId(taskId)}`)}`;

/**
 * Shell functions: boat_sha256 (of stdin), and boat_inventory, a checkout's
 * local refs as the fingerprint reads them: HEAD, every ref outside
 * refs/remotes (sorted byte-wise), then each stash entry, newest first.
 * inventoryText builds the same text from archived refs.
 */
const INVENTORY_FN = String.raw`boat_sha256() { if command -v sha256sum >/dev/null 2>&1; then sha256sum; else shasum -a 256; fi | awk '{ print $1 }'; }
boat_inventory() {
  H=$(git rev-parse --verify -q HEAD 2>/dev/null) || H=none
  printf 'HEAD %s\n' "$H"
  git for-each-ref --format='%(objectname) %(refname)' | awk '$2 !~ /^refs\/(remotes|boat-archive)\//' | LC_ALL=C sort
  { git log -g --format=%H refs/stash -- 2>/dev/null || true; } | awk '{ printf "stash %d %s\n", NR - 1, $1 }'
}`;

/**
 * Shell functions: does the checkout in the current folder have a git
 * submodule? Each prints yes or no, and exits non-zero when it can't tell
 * (the caller keeps the task). boat_submodule_here: a .gitmodules file, a
 * modules folder in its git dir (a submodule initialized there), or a
 * submodule (a gitlink, mode 160000) in its index.
 * boat_submodule_history (stdin: boat_inventory's lines; $1: origin's
 * branch tips as just fetched): a gitlink added, changed or removed in any
 * commit those refs, HEAD and stash entries reach that origin's branches
 * don't, read from the commits' trees only (no rename detection, so a
 * blobless checkout fetches nothing), whatever the checkout's config says
 * to ignore. A ref that isn't a commit: its tree, if it has one.
 */
const SUBMODULE_FN = String.raw`boat_submodule_here() {
  [ -e .gitmodules ] && { echo yes; return 0; }
  SM_DIR=$(git rev-parse --git-dir 2>/dev/null) || return 1
  SM_COMMON=$(git rev-parse --git-common-dir 2>/dev/null) || return 1
  if [ -e "$SM_DIR/modules" ] || [ -e "$SM_COMMON/modules" ]; then echo yes; return 0; fi
  SM_INDEX=$(git ls-files --stage 2>/dev/null) || return 1
  if grep -q '^160000 ' <<<"$SM_INDEX"; then echo yes; else echo no; fi
}
boat_submodule_history() {
  SM_TIPS=
  while read -r SM_A SM_B SM_C; do
    case "$SM_A" in
      (HEAD) [ "$SM_B" = none ] && continue; SM_T=$SM_B ;;
      (stash) SM_T=$SM_C ;;
      (*) SM_T=$SM_A ;;
    esac
    if SM_P=$(git rev-parse --verify -q "$SM_T^{commit}" 2>/dev/null); then SM_TIPS="$SM_TIPS $SM_P"
    elif SM_P=$(git rev-parse --verify -q "$SM_T^{tree}" 2>/dev/null); then
      SM_TREE=$(git ls-tree -r "$SM_P" 2>/dev/null) || return 1
      if grep -q '^160000 ' <<<"$SM_TREE"; then echo yes; return 0; fi
    fi
  done
  [ -n "$SM_TIPS" ] || { echo no; return 0; }
  SM_NOT=
  [ -z "$1" ] || SM_NOT="--not $1"
  SM_RAW=$(git -c diff.ignoreSubmodules=none log --raw --root -m --no-renames --no-abbrev --ignore-submodules=none --format= $SM_TIPS $SM_NOT -- 2>/dev/null) || return 1
  if grep -qE '^:[0-7]{6} 160000 |^:160000 ' <<<"$SM_RAW"; then echo yes; else echo no; fi
}`;

const PRELUDE = `set -uo pipefail
export GIT_TERMINAL_PROMPT=0 GIT_OPTIONAL_LOCKS=0 LC_ALL=C
${SAFE_GIT_FN}
${CLEAN_TREE_FN}
${INVENTORY_FN}
${SUBMODULE_FN}`;

/**
 * The bundle script: every checkout clean and with an origin before
 * anything; then each one fetched, its refs listed, bundled and checked.
 * Prints BOAT_ITEM per ref, then BOAT_BUNDLE (or BOAT_NOBUNDLE: origin has
 * it all) per repo, and BOAT_ARCHIVE_DONE; or one BOAT_ARCHIVE_ERROR <i>
 * <step> and nothing more. Git's own output is never printed.
 */
export function bundleScript(targets: readonly ArchiveTarget[], taskId: string, maxBytes = ARCHIVE_MAX_BYTES): string {
  const each = (body: (target: ArchiveTarget, index: number) => string) => targets.map(body).join("\n");
  return `${PRELUDE}
STAGE=${stage(taskId)}
fail() { echo "BOAT_ARCHIVE_ERROR $1 $2"; exit 3; }
${each((target, i) => `cd ${shellQuote(target.path)} 2>/dev/null || fail ${i} missing
SM=$(boat_submodule_here) || fail ${i} subcheck
[ "$SM" = no ] || fail ${i} submodule
boat_clean_tree >/dev/null 2>&1 || fail ${i} dirty
git remote get-url origin >/dev/null 2>&1 || fail ${i} origin`)}
${each((target, i) => `cd ${shellQuote(target.path)} 2>/dev/null || fail ${i} missing
git fetch --quiet --prune --no-tags --no-recurse-submodules origin '+refs/heads/*:refs/remotes/origin/*' >/dev/null 2>&1 || fail ${i} access`)}
rm -rf "$STAGE" && mkdir -p "$STAGE" || fail 0 bundle
${each((target, i) => `cd ${shellQuote(target.path)} 2>/dev/null || fail ${i} missing
W="$STAGE/${i}"
mkdir -p "$W" || fail ${i} bundle
boat_inventory > "$W/inventory" || fail ${i} read
FP=$(boat_sha256 < "$W/inventory")
HEAD_SHA=$(awk '$1 == "HEAD" { print $2 }' "$W/inventory")
BRANCH=$(git symbolic-ref --short -q HEAD 2>/dev/null) || BRANCH=HEAD
OBJ=$(cd "$(git rev-parse --git-path objects)" && pwd -P) || fail ${i} bundle
git init --quiet --bare "$W/r.git" >/dev/null 2>&1 || fail ${i} bundle
printf '%s\\n' "$OBJ" > "$W/r.git/objects/info/alternates" || fail ${i} bundle
awk '$1 == "HEAD" { if ($2 != "none") print "create refs/boat-archive/head " $2; next }
  $1 == "stash" { print "create refs/boat-archive/stash/" $2 " " $3; next }
  { print "create " $2 " " $1 }' "$W/inventory" | git --git-dir="$W/r.git" update-ref --stdin >/dev/null 2>&1 || fail ${i} bundle
NOT=$(git for-each-ref --format='%(objectname)' refs/remotes/origin/ | LC_ALL=C sort -u | tr '\\n' ' ')
SM=$(boat_submodule_history "$NOT" < "$W/inventory") || fail ${i} subcheck
[ "$SM" = no ] || fail ${i} submodule
BUNDLED=0
if [ -n "$(git --git-dir="$W/r.git" for-each-ref --count=1)" ]; then
  if OUT=$(git --git-dir="$W/r.git" bundle create "$W/work.bundle" --all \${NOT:+--not $NOT} 2>&1); then BUNDLED=1
  else case "$OUT" in (*"empty bundle"*) ;; (*) fail ${i} bundle ;; esac; fi
fi
: > "$W/heads"
SUM=- SIZE=0
if [ "$BUNDLED" = 1 ]; then
  git --git-dir="$W/r.git" bundle verify "$W/work.bundle" >/dev/null 2>&1 || fail ${i} verify
  git --git-dir="$W/r.git" bundle list-heads "$W/work.bundle" > "$W/heads" 2>/dev/null || fail ${i} verify
  SIZE=$(wc -c < "$W/work.bundle" | tr -d ' ')
  [ "$SIZE" -le ${Math.trunc(maxBytes)} ] || fail ${i} large
  SUM=$(boat_sha256 < "$W/work.bundle")
fi
while read -r A B C; do
  case "$A" in
    (HEAD) [ "$B" = none ] && continue; NAME=refs/boat-archive/head; SHA=$B ;;
    (stash) NAME="refs/boat-archive/stash/$B"; SHA=$C ;;
    (*) NAME=$B; SHA=$A ;;
  esac
  if grep -qxF "$SHA $NAME" "$W/heads"; then WHERE=bundle
  elif [ -n "$NOT" ] && [ "$(git cat-file -t "$SHA" 2>/dev/null)" = commit ] && R=$(git rev-list -n 1 "$SHA" --not $NOT -- 2>/dev/null) && [ -z "$R" ]; then WHERE=origin
  else fail ${i} verify; fi
  echo "BOAT_ITEM ${i} $WHERE $SHA $NAME"
done < "$W/inventory"
if [ "$BUNDLED" = 1 ]; then echo "BOAT_BUNDLE ${i} $SUM $SIZE $FP $HEAD_SHA $BRANCH"; else echo "BOAT_NOBUNDLE ${i} $FP $HEAD_SHA $BRANCH"; fi`)}
echo "BOAT_ARCHIVE_DONE"
`;
}

/** One chunk of repo `index`'s bundle, base64 on one line. */
export function chunkScript(taskId: string, index: number, chunk: number, chunkBytes = ARCHIVE_CHUNK_BYTES): string {
  return `set -uo pipefail
F=${stage(taskId)}/${Math.trunc(index)}/work.bundle
[ -f "$F" ] || { echo BOAT_CHUNK_MISSING; exit 3; }
printf 'BOAT_CHUNK '
dd if="$F" bs=${Math.trunc(chunkBytes)} skip=${Math.trunc(chunk)} count=1 2>/dev/null | base64 | tr -d '\\n'
printf '\\nBOAT_CHUNK_END\\n'
`;
}

/** The sandbox's copy of the bundles goes once they're on this machine (or the archive failed). */
export function dropScript(taskId: string): string {
  return `rm -rf ${stage(taskId)}\necho BOAT_ARCHIVE_DROPPED\n`;
}

/** Read every checkout again: clean or not, and its fingerprint now. */
export function inventoryScript(targets: readonly ArchiveTarget[]): string {
  return `${PRELUDE}
${targets.map((target, i) => `if cd ${shellQuote(target.path)} 2>/dev/null; then
  if ! SM=$(boat_submodule_here); then STATE=subcheck
  elif [ "$SM" != no ]; then STATE=submodule
  elif boat_clean_tree >/dev/null 2>&1; then STATE=clean
  else STATE=dirty; fi
  if INV=$(boat_inventory); then FP=$(printf '%s\\n' "$INV" | boat_sha256); else FP=-; fi
  if [ "$STATE" = clean ] && [ "$FP" != - ]; then
    NOT=$(git for-each-ref --format='%(objectname)' refs/remotes/origin/ | LC_ALL=C sort -u | tr '\\n' ' ')
    if ! SM=$(boat_submodule_history "$NOT" <<<"$INV"); then STATE=subcheck
    elif [ "$SM" != no ]; then STATE=submodule; fi
  fi
  echo "BOAT_INVENTORY ${i} $STATE $FP"
else echo "BOAT_INVENTORY ${i} missing -"; fi`).join("\n")}
echo "BOAT_INVENTORY_DONE"
`;
}

const STEP_FAILURE: Record<string, ArchiveFailure> = {
  missing: "no-checkout",
  dirty: "uncommitted-changes",
  origin: "no-origin",
  access: "no-access-to-origin",
  read: "work-unreadable",
  bundle: "archive-verification-failed",
  verify: "archive-verification-failed",
  large: "archive-too-large",
  submodule: "has-submodule",
  subcheck: "submodule-check-failed",
};

const SHA = "[0-9a-f]{40}(?:[0-9a-f]{24})?";
const REF = String.raw`refs\/\S+`;

/** What the bundle script found, per repo, before anything is copied. */
export interface BundleRead {
  path: string;
  repo: string | null;
  branch: string;
  head: string | null;
  fingerprint: string;
  refs: ArchivedRef[];
  bundle: { sha256: string; bytes: number } | null;
}

/**
 * The bundle script's output. Ok only with BOAT_ARCHIVE_DONE, exit 0, one
 * BOAT_BUNDLE or BOAT_NOBUNDLE per checkout, its refs making the
 * fingerprint it read, and a bundle exactly when a ref is in one.
 */
export function parseBundles(stdout: string, exitCode: number | null, targets: readonly ArchiveTarget[]): { ok: true; repos: BundleRead[] } | { ok: false; code: ArchiveFailure } {
  const failed = /^BOAT_ARCHIVE_ERROR (\d+) ([a-z]+)$/m.exec(stdout);
  if (failed) return { ok: false, code: STEP_FAILURE[failed[2]!] ?? "work-unreadable" };
  if (exitCode !== 0 || !/^BOAT_ARCHIVE_DONE$/m.test(stdout)) return { ok: false, code: "work-unreadable" };
  if (targets.length === 0) return { ok: false, code: "no-checkout" };
  const repos: BundleRead[] = [];
  for (const [i, target] of targets.entries()) {
    const bundled = [...stdout.matchAll(new RegExp(`^BOAT_BUNDLE ${i} ([0-9a-f]{64}) (\\d+) ([0-9a-f]{64}) (${SHA}|none) (\\S+)$`, "gm"))];
    const plain = [...stdout.matchAll(new RegExp(`^BOAT_NOBUNDLE ${i} ([0-9a-f]{64}) (${SHA}|none) (\\S+)$`, "gm"))];
    if (bundled.length + plain.length !== 1) return { ok: false, code: "work-unreadable" };
    const refs = [...stdout.matchAll(new RegExp(`^BOAT_ITEM ${i} (bundle|origin) (${SHA}) (${REF})$`, "gm"))].map((m) => ({ name: m[3]!, sha: m[2]!, where: m[1] as "bundle" | "origin" }));
    const [fingerprint, head, branch] = bundled[0] ? [bundled[0][3]!, bundled[0][4]!, bundled[0][5]!] : [plain[0]![1]!, plain[0]![2]!, plain[0]![3]!];
    const bundle = bundled[0] ? { sha256: bundled[0][1]!, bytes: Number(bundled[0][2]) } : null;
    if (fingerprintOf(refs) !== fingerprint) return { ok: false, code: "archive-verification-failed" };
    if ((bundle === null) === refs.some((ref) => ref.where === "bundle")) return { ok: false, code: "archive-verification-failed" };
    if (bundle && (!Number.isSafeInteger(bundle.bytes) || bundle.bytes <= 0)) return { ok: false, code: "archive-verification-failed" };
    repos.push({ path: target.path, repo: target.repo, branch, head: head === "none" ? null : head, fingerprint, refs, bundle });
  }
  return { ok: true, repos };
}

/** The text boat_inventory prints for these refs: HEAD, the refs sorted byte-wise, then the stash entries in order. */
export function inventoryText(refs: readonly Pick<ArchivedRef, "name" | "sha">[]): string {
  const head = refs.find((ref) => ref.name === "refs/boat-archive/head")?.sha ?? "none";
  const plain = refs
    .filter((ref) => !ref.name.startsWith("refs/boat-archive/"))
    .map((ref) => `${ref.sha} ${ref.name}`)
    .sort((a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b)));
  const stash = refs
    .flatMap((ref) => {
      const n = /^refs\/boat-archive\/stash\/(\d+)$/.exec(ref.name)?.[1];
      return n === undefined ? [] : [{ n: Number(n), sha: ref.sha }];
    })
    .sort((a, b) => a.n - b.n)
    .map(({ n, sha }) => `stash ${n} ${sha}`);
  return [`HEAD ${head}`, ...plain, ...stash].map((line) => `${line}\n`).join("");
}
export const fingerprintOf = (refs: readonly Pick<ArchivedRef, "name" | "sha">[]): string => createHash("sha256").update(inventoryText(refs)).digest("hex");

/** git on this machine, with no hook, prompt or GIT_* setting of the environment's. */
export const localGit: LocalGit = (args, cwd) =>
  new Promise((resolve) => {
    const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_")));
    execFile("git", ["-c", "core.hooksPath=/dev/null", ...args], { cwd, timeout: 120_000, maxBuffer: 16 << 20, env: { ...env, GIT_TERMINAL_PROMPT: "0", LC_ALL: "C" } }, (error, stdout) => {
      const code = error ? (typeof (error as { code?: unknown }).code === "number" ? (error as { code: number }).code : 1) : 0;
      resolve({ code, stdout: String(stdout) });
    });
  });

/**
 * On this machine: is `file` a git bundle whose refs are exactly what the
 * sandbox put in it? Its header must say so, and `git bundle list-heads`
 * must list every ref the sandbox put in the bundle at the same commit.
 * (`git bundle verify` ran in the sandbox, where the commits the bundle
 * builds on are; the bytes here are those bytes, by size and SHA-256.)
 */
export async function verifyCopy(file: string, refs: readonly ArchivedRef[], git: LocalGit = localGit): Promise<boolean> {
  const handle = await open(file, "r");
  try {
    const { buffer, bytesRead } = await handle.read(Buffer.alloc(32), 0, 32, 0);
    if (!/^# v[23] git bundle\n/.test(buffer.subarray(0, bytesRead).toString("latin1"))) return false;
  } finally {
    await handle.close();
  }
  const listed = await git(["bundle", "list-heads", file]);
  if (listed.code !== 0) return false;
  const heads = new Set(listed.stdout.split("\n").map((line) => line.trim()).filter(Boolean));
  const inBundle = refs.filter((ref) => ref.where === "bundle");
  return inBundle.length > 0 && inBundle.every((ref) => heads.has(`${ref.sha} ${ref.name}`));
}

export interface ArchiveTaskInput {
  taskId: string;
  targets: readonly ArchiveTarget[];
  exec: ArchiveExec;
  /** Where bundles live on this machine (the plugin's data folder); null: nowhere, so nothing is archived. */
  dir: string | null;
  chunkBytes?: number;
  maxBytes?: number;
  git?: LocalGit;
  now?: () => Date;
}

const BUNDLE_TIMEOUT_MS = 300_000;
const CHUNK_TIMEOUT_MS = 120_000;
const DROP_TIMEOUT_MS = 60_000;

/**
 * Archive a task's work: bundle it in the sandbox, copy each bundle here,
 * check it, and keep it. Never throws: anything that goes wrong is a code.
 */
export async function archiveTask(input: ArchiveTaskInput): Promise<ArchiveOutcome> {
  const taskId = archiveTaskId(input.taskId);
  if (!input.dir) return archiveFailed("no-archive-storage");
  if (input.targets.length === 0) return archiveFailed("no-checkout");
  const chunkBytes = Math.max(3, Math.trunc(input.chunkBytes ?? ARCHIVE_CHUNK_BYTES));
  const git = input.git ?? localGit;
  const drop = () => input.exec(dropScript(taskId), DROP_TIMEOUT_MS).catch(() => undefined);
  let run: { stdout: string; exitCode: number | null };
  try {
    run = await input.exec(bundleScript(input.targets, taskId, input.maxBytes), BUNDLE_TIMEOUT_MS);
  } catch {
    await drop();
    return archiveFailed("sandbox-unreachable");
  }
  const read = parseBundles(run.stdout, run.exitCode, input.targets);
  if (!read.ok) {
    await drop();
    return archiveFailed(read.code);
  }
  const folder = join(input.dir, taskId);
  const now = input.now?.() ?? new Date();
  const stamp = now.toISOString().replace(/[:.]/g, "-");
  const repos: Omit<ArchivedRepo, "restore">[] = [];
  try {
    try {
      await mkdir(folder, { recursive: true, mode: 0o700 });
      await chmod(folder, 0o700);
    } catch {
      return archiveFailed("no-archive-storage");
    }
    for (const [index, repo] of read.repos.entries()) {
      if (repo.bundle === null) {
        repos.push({ ...repo, bundle: null });
        continue;
      }
      const file = join(folder, `${stamp}-${index}.bundle`);
      const part = `${file}.part`;
      const copied = await copyBundle(input.exec, taskId, index, repo.bundle, part, chunkBytes);
      if (copied !== null) return archiveFailed(copied);
      if (!(await verifyCopy(part, repo.refs, git).catch(() => false))) {
        await rm(part, { force: true }).catch(() => undefined);
        return archiveFailed("archive-verification-failed");
      }
      try {
        await rename(part, file);
      } catch {
        await rm(part, { force: true }).catch(() => undefined);
        return archiveFailed("no-archive-storage");
      }
      repos.push({ ...repo, bundle: { file, ...repo.bundle } });
    }
    // The exact names, only here: the restore file, next to the bundles (mode 0600).
    const restore = join(folder, `${stamp}.restore.json`);
    if (!(await writePrivate(restore, JSON.stringify({ taskId, archivedAt: now.toISOString(), repos }, null, 2)))) return archiveFailed("no-archive-storage");
    return { ok: true, repos: repos.map((repo) => ({ ...repo, restore })) };
  } finally {
    await drop();
  }
}

/** Write a new file only the owner can read (mode 0600). False when it can't be written whole. */
async function writePrivate(file: string, text: string): Promise<boolean> {
  let handle;
  try {
    handle = await open(file, "wx", 0o600);
    await handle.writeFile(text);
    return true;
  } catch {
    await handle?.close().catch(() => undefined);
    handle = undefined;
    await rm(file, { force: true }).catch(() => undefined);
    return false;
  } finally {
    await handle?.close().catch(() => undefined);
  }
}

/** Copy one bundle out, chunk by chunk, into `part` (mode 0600). Null when every byte is there and its SHA-256 matches. */
async function copyBundle(exec: ArchiveExec, taskId: string, index: number, bundle: { sha256: string; bytes: number }, part: string, chunkBytes: number): Promise<ArchiveFailure | null> {
  let handle;
  try {
    handle = await open(part, "wx", 0o600);
  } catch {
    return "no-archive-storage";
  }
  const hash = createHash("sha256");
  let written = 0;
  let ok = false;
  try {
    for (let chunk = 0; written < bundle.bytes; chunk++) {
      let out: { stdout: string; exitCode: number | null };
      try {
        out = await exec(chunkScript(taskId, index, chunk, chunkBytes), CHUNK_TIMEOUT_MS);
      } catch {
        return "archive-copy-failed";
      }
      const match = /^BOAT_CHUNK ([A-Za-z0-9+/=]*)\nBOAT_CHUNK_END$/m.exec(out.stdout);
      if (out.exitCode !== 0 || !match) return "archive-copy-failed";
      const data = Buffer.from(match[1]!, "base64");
      if (data.length !== Math.min(chunkBytes, bundle.bytes - written)) return "archive-copy-failed";
      await handle.write(data);
      hash.update(data);
      written += data.length;
    }
    if (hash.digest("hex") !== bundle.sha256) return "archive-verification-failed";
    ok = true;
    return null;
  } catch {
    return "no-archive-storage";
  } finally {
    await handle.close().catch(() => undefined);
    if (!ok) await rm(part, { force: true }).catch(() => undefined);
  }
}

/**
 * Right before Clear all lets go: is every checkout still clean, with the
 * refs, HEAD and stash entries it had when it was archived? "changed" for
 * any difference (archive it again, or keep it); a code when it can't tell.
 */
export async function archiveStillCurrent(targets: readonly ArchiveTarget[], exec: ArchiveExec, archived: readonly Pick<ArchivedRepo, "path" | "fingerprint">[]): Promise<"same" | "changed" | ArchiveFailure> {
  if (targets.length === 0 || targets.length !== archived.length || targets.some((target, i) => target.path !== archived[i]!.path)) return "changed";
  let out: { stdout: string; exitCode: number | null };
  try {
    out = await exec(inventoryScript(targets), 120_000);
  } catch {
    return "sandbox-unreachable";
  }
  if (out.exitCode !== 0 || !/^BOAT_INVENTORY_DONE$/m.test(out.stdout)) return "work-unreadable";
  for (const [i, repo] of archived.entries()) {
    const line = new RegExp(`^BOAT_INVENTORY ${i} (clean|dirty|missing|submodule|subcheck) ([0-9a-f]{64}|-)$`, "m").exec(out.stdout);
    if (line?.[1] === "submodule") return "has-submodule";
    if (line?.[1] === "subcheck") return "submodule-check-failed";
    if (!line || line[2] === "-") return line?.[1] === "missing" ? "no-checkout" : "work-unreadable";
    if (line[1] === "dirty") return "uncommitted-changes";
    if (line[2] !== repo.fingerprint) return "changed";
  }
  return "same";
}

/** "acme/web: boat/x at abc1234, 3 refs in a git bundle on this machine (sha256 1a2b3c4d5e6f…), 1 on origin", for the task's history and the log. */
export function archiveLine(repo: ArchivedRepo): string {
  const shown = shownArchive(repo);
  const name = shown.repo ?? shown.path;
  const at = repo.head ? `${shown.branch} at ${repo.head.slice(0, 7)}` : shown.branch;
  const bundled = repo.refs.filter((ref) => ref.where === "bundle").length;
  const onOrigin = repo.refs.length - bundled;
  const plural = (n: number) => `${n} ref${n === 1 ? "" : "s"}`;
  if (repo.bundle === null) return `${name}: ${at}, nothing origin doesn't have (${plural(onOrigin)} on origin)`;
  return `${name}: ${at}, ${plural(bundled)} in a git bundle on this machine (sha256 ${repo.bundle.sha256.slice(0, 12)}…)${onOrigin ? `, ${plural(onOrigin)} on origin` : ""}`;
}
