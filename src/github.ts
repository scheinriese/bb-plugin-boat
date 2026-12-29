// Read single files from GitHub with the bb server machine's `gh` login
// (GitHub is the source of truth; orchestrators may run anywhere).
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { pullRequestFactsSchema } from "../contract-merge.ts";

const MAX_BYTES = 200 * 1024;
// What a signed-out gh prints ("Welcome to GitHub CLI! … run `gh auth login`").
const SIGNED_OUT = /not logged in|gh auth login|no accounts/i;
// Short: an edited rules file should reach the next boat_protocol call.
const CACHE_MS = 30_000;

/** ref null: the repo's default branch. */
export type RepoFileReader = (repo: string, path: string, ref: string | null, signal?: AbortSignal) => Promise<string>;

function ghBinary(): string {
  // Tests point this at a fake gh.
  if (process.env.BOAT_PLUGIN_GH) return process.env.BOAT_PLUGIN_GH;
  for (const candidate of ["/opt/homebrew/bin/gh", "/usr/local/bin/gh", "/usr/bin/gh"]) {
    if (existsSync(candidate)) return candidate;
  }
  return "gh";
}

/** `contents/` API path for a repo-relative file (each segment encoded). */
export function contentsPath(repo: string, path: string, ref: string | null): string {
  const file = path
    .split("/")
    .filter((segment) => segment !== "" && segment !== ".")
    .map(encodeURIComponent)
    .join("/");
  return `repos/${repo}/contents/${file}${ref === null ? "" : `?ref=${encodeURIComponent(ref)}`}`;
}

/** Raw file content via `gh api`, cached for a few minutes. */
export function createRepoFileReader(): RepoFileReader {
  const cache = new Map<string, { at: number; text: string }>();
  return (repo, path, ref, signal) => {
    const key = `${repo}\n${path}\n${ref}`;
    const hit = cache.get(key);
    if (hit && Date.now() - hit.at < CACHE_MS) return Promise.resolve(hit.text);
    return new Promise((resolve, reject) => {
      execFile(
        ghBinary(),
        ["api", "-H", "Accept: application/vnd.github.raw", contentsPath(repo, path, ref)],
        { timeout: 20_000, maxBuffer: MAX_BYTES * 2, signal, env: { ...process.env, GH_PROMPT_DISABLED: "1", NO_COLOR: "1" } },
        (error, stdout, stderr) => {
          if (error) {
            const text = `${stderr}`.trim() || error.message;
            const detail = text.split("\n").map((line) => line.trim()).filter((line) => line !== "").slice(-2).join(" ");
            reject(
              new Error(
                /ENOENT/.test(error.message)
                  ? "the GitHub CLI (gh) isn't installed on the bb server's machine"
                  : SIGNED_OUT.test(text)
                    ? "the GitHub CLI (gh) on the bb server's machine isn't signed in (run `gh auth login` there)"
                    : detail,
              ),
            );
            return;
          }
          if (Buffer.byteLength(stdout) > MAX_BYTES) {
            reject(new Error(`the file is larger than ${MAX_BYTES / 1024} KiB`));
            return;
          }
          cache.set(key, { at: Date.now(), text: stdout });
          resolve(stdout);
        },
      );
    });
  };
}

/** Is `gh` on this computer installed and signed in? (`gh auth status`; read-only.) */
export function ghStatus(signal?: AbortSignal): Promise<{ state: "ok" | "not-installed" | "signed-out" | "unknown"; detail: string | null }> {
  return new Promise((resolve) => {
    execFile(
      ghBinary(),
      ["auth", "status"],
      { timeout: 10_000, signal, env: { ...process.env, GH_PROMPT_DISABLED: "1", NO_COLOR: "1" } },
      (error, _stdout, stderr) => {
        if (!error) return resolve({ state: "ok", detail: null });
        if (/ENOENT/.test(error.message)) return resolve({ state: "not-installed", detail: null });
        const text = `${stderr}`.trim();
        resolve(SIGNED_OUT.test(text) ? { state: "signed-out", detail: null } : { state: "unknown", detail: text.split("\n").at(-1) ?? null });
      },
    );
  });
}

/** Only canonical GitHub PR URLs that belong to this task's repository. */
export function pullRequestNumber(repo: string, url: string): number {
  if (!/^[\w.-]+\/[\w.-]+$/.test(repo)) throw new Error("The task repository is invalid.");
  const parsed = new URL(url);
  const match = /^\/([^/]+\/[^/]+)\/pull\/([1-9]\d*)\/?$/.exec(parsed.pathname);
  if (parsed.protocol !== "https:" || parsed.hostname !== "github.com" || parsed.port || parsed.username || parsed.password || parsed.search || parsed.hash || !match || match[1].toLowerCase() !== repo.toLowerCase() || !Number.isSafeInteger(Number(match[2]))) {
    throw new Error("The pull request doesn't belong to this task's repository.");
  }
  return Number(match[2]);
}

/** Bounded, cancellable invocation of the existing server-side gh path. */
function gh(args: string[], signal?: AbortSignal): Promise<string> {
  return new Promise((resolve, reject) => execFile(ghBinary(), args,
    { timeout: 30_000, maxBuffer: MAX_BYTES, signal, env: { ...process.env, GH_PROMPT_DISABLED: "1", NO_COLOR: "1" } },
    (error, stdout, stderr) => error ? reject(new Error((String(stderr).trim() || error.message).slice(0, 600))) : resolve(stdout)));
}

/**
 * `gh api` for auto delivery's Undo (src/auto-ship.ts): a revert commit, a
 * fast-forward ref update, a branch, a merge or a revert pull request. Never
 * a DELETE and never a forced ref update: those refuse here, before gh runs.
 */
export async function ghApi(args: string[], signal?: AbortSignal): Promise<unknown> {
  const method = args.findIndex((arg) => arg === "-X" || arg === "--method");
  if (method !== -1 && /^delete$/i.test(args[method + 1] ?? "")) throw new Error("Harbormaster never deletes anything on GitHub.");
  if (args.some((arg) => /^force=(?!false$)/i.test(arg))) throw new Error("Harbormaster never force-updates a branch.");
  const out = await gh(["api", ...args], signal);
  return out.trim() === "" ? null : JSON.parse(out);
}

const PR_QUERY = `query($owner:String!,$name:String!,$number:Int!){repository(owner:$owner,name:$name){mergeCommitAllowed squashMergeAllowed rebaseMergeAllowed pullRequest(number:$number){number url title headRefOid baseRefOid headRefName baseRefName additions deletions state isDraft mergeable mergeStateStatus reviewDecision files(first:50){totalCount pageInfo{hasNextPage} nodes{path additions deletions}} commits(last:1){totalCount nodes{commit{statusCheckRollup{contexts(first:100){pageInfo{hasNextPage} nodes{__typename ... on CheckRun{name status conclusion detailsUrl} ... on StatusContext{context state targetUrl}}}}}}}}}}`;

/** No cache: confirmations always see fresh HEAD, branch rules and checks. */
export async function getPullRequest(repo: string, url: string, signal?: AbortSignal): Promise<import("../contract-merge.ts").PullRequestFacts> {
  const number = pullRequestNumber(repo, url);
  const [owner, name] = repo.split("/");
  const raw = JSON.parse(await gh(["api", "graphql", "-f", `query=${PR_QUERY}`, "-f", `owner=${owner}`, "-f", `name=${name}`, "-F", `number=${number}`], signal));
  if (raw.errors?.length) throw new Error("GitHub couldn't read the pull request and checks. Try again.");
  const repository = raw.data?.repository;
  const pr = repository?.pullRequest;
  if (!pr) throw new Error("GitHub couldn't find this task's pull request.");
  const contexts = pr.commits?.nodes?.[0]?.commit?.statusCheckRollup?.contexts;
  const facts = pullRequestFactsSchema.parse({ repo, number: pr.number, url: pr.url, title: pr.title, head: pr.headRefOid, base: pr.baseRefOid,
    headBranch: pr.headRefName, baseBranch: pr.baseRefName, additions: pr.additions, deletions: pr.deletions, commits: pr.commits.totalCount,
    state: pr.state, draft: pr.isDraft, mergeable: pr.mergeable, mergeState: pr.mergeStateStatus, reviewDecision: pr.reviewDecision ?? "",
    checks: (contexts?.nodes ?? []).map((check: Record<string, string | null>) => ({ name: check.name ?? check.context,
      state: check.__typename === "CheckRun" ? check.status === "COMPLETED" ? check.conclusion ?? "UNKNOWN" : check.status : check.state,
      url: check.detailsUrl || check.targetUrl || null })), checksTruncated: contexts?.pageInfo?.hasNextPage ?? false,
    ...(pr.files ? { files: pr.files.nodes, fileCount: pr.files.totalCount, filesTruncated: pr.files.pageInfo.hasNextPage } : {}),
    mergeMethod: repository.mergeCommitAllowed ? "merge" : repository.squashMergeAllowed ? "squash" : repository.rebaseMergeAllowed ? "rebase" : null,
  });
  if (facts.number !== number || pullRequestNumber(repo, facts.url) !== number) throw new Error("GitHub returned a different pull request.");
  return facts;
}

/** Take a draft pull request out of draft (auto delivery, once everything else checks out). */
export async function markPullRequestReady(facts: Pick<import("../contract-merge.ts").PullRequestFacts, "repo" | "url">, signal?: AbortSignal): Promise<void> {
  await gh(["pr", "ready", String(pullRequestNumber(facts.repo, facts.url)), "--repo", facts.repo], signal);
}

/** Atomic server-side HEAD guard; no admin bypass, auto-merge or branch deletion. */
export async function mergePullRequest(facts: import("../contract-merge.ts").PullRequestFacts, signal?: AbortSignal): Promise<void> {
  const checked = pullRequestFactsSchema.parse(facts);
  const number = pullRequestNumber(checked.repo, checked.url);
  if (checked.mergeMethod === null) throw new Error("This repository has no enabled merge method.");
  await gh(["pr", "merge", String(number), "--repo", checked.repo, `--${checked.mergeMethod}`, "--match-head-commit", checked.head], signal);
}

/** Where a pull request stands on GitHub. */
export type PullRequestState = "OPEN" | "MERGED" | "CLOSED";
/** Pull requests per GraphQL call: one call answers this many at most. */
export const PR_STATES_BATCH = 20;
const PR_URL = /^https:\/\/github\.com\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)\/pull\/([1-9]\d{0,9})\/?$/;

/** A canonical GitHub pull request URL's parts, or null for anything else. */
export function parsePullRequestUrl(url: string): { owner: string; name: string; number: number; url: string } | null {
  const match = PR_URL.exec(url.trim());
  if (!match) return null;
  const number = Number(match[3]);
  if (!Number.isSafeInteger(number)) return null;
  return { owner: match[1], name: match[2], number, url: `https://github.com/${match[1]}/${match[2]}/pull/${number}` };
}

/**
 * One read-only GraphQL query for the states of up to PR_STATES_BATCH pull
 * requests: owners, names and numbers only ever come from parsePullRequestUrl,
 * so nothing else can reach the query.
 */
export function pullRequestStatesQuery(urls: readonly string[]): { query: string; aliases: Map<string, string> } {
  const aliases = new Map<string, string>();
  const parts: string[] = [];
  for (const [index, url] of urls.slice(0, PR_STATES_BATCH).entries()) {
    const pr = parsePullRequestUrl(url);
    if (!pr) continue;
    aliases.set(`p${index}`, pr.url);
    parts.push(`p${index}: repository(owner: "${pr.owner}", name: "${pr.name}") { pullRequest(number: ${pr.number}) { state } }`);
  }
  return { query: `query { ${parts.join(" ")} }`, aliases };
}

/**
 * `gh api graphql`'s answer. GitHub answers a pull request it can't find
 * with an error beside the others' data, and gh then exits non-zero with
 * that answer on stdout: it counts when it carries data.
 */
function ghGraphql(query: string, signal?: AbortSignal): Promise<string> {
  return new Promise((resolve, reject) =>
    execFile(
      ghBinary(),
      ["api", "graphql", "-f", `query=${query}`],
      { timeout: 30_000, maxBuffer: MAX_BYTES, signal, env: { ...process.env, GH_PROMPT_DISABLED: "1", NO_COLOR: "1" } },
      (error, stdout, stderr) => {
        if (!error || /^\s*\{\s*"data"\s*:\s*\{/.test(String(stdout))) resolve(String(stdout));
        else reject(new Error((String(stderr).trim() || error.message).slice(0, 600)));
      },
    ),
  );
}

/** The states a pullRequestStatesQuery answer gives, by URL; a pull request it didn't find is left out. */
export function readPullRequestStates(raw: unknown, aliases: ReadonlyMap<string, string>): Map<string, PullRequestState> {
  const states = new Map<string, PullRequestState>();
  const data = (raw as { data?: Record<string, { pullRequest?: { state?: unknown } | null } | null> } | null)?.data ?? {};
  for (const [alias, url] of aliases) {
    const state = data[alias]?.pullRequest?.state;
    if (state === "OPEN" || state === "MERGED" || state === "CLOSED") states.set(url, state);
  }
  return states;
}

/**
 * Where these pull requests stand, read with the bb server machine's `gh`
 * login: one GraphQL call per PR_STATES_BATCH of them, read-only. A pull
 * request GitHub didn't answer for is left out; a call that fails throws, and
 * the caller keeps what it had.
 */
export async function pullRequestStates(urls: readonly string[], signal?: AbortSignal): Promise<Map<string, PullRequestState>> {
  const states = new Map<string, PullRequestState>();
  const valid = [...new Set(urls.flatMap((url) => parsePullRequestUrl(url)?.url ?? []))];
  for (let at = 0; at < valid.length; at += PR_STATES_BATCH) {
    const { query, aliases } = pullRequestStatesQuery(valid.slice(at, at + PR_STATES_BATCH));
    if (!aliases.size) continue;
    let raw: unknown;
    try {
      raw = JSON.parse(await ghGraphql(query, signal));
    } catch (error) {
      throw new Error(`GitHub couldn't say where the pull requests stand: ${error instanceof Error ? error.message : String(error)}`.slice(0, 600));
    }
    for (const [url, state] of readPullRequestStates(raw, aliases)) states.set(url, state);
  }
  return states;
}
