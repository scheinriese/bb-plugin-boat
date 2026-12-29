// The relevance re-check (docs/team/SPEC.md §5.10): asks and adopted
// Harbormaster decisions that still wait on the owner although what they ask
// about no longer needs them. Its pull request merged or closed, its task
// shipped, was cancelled or closed, its sandbox was deleted, or a newer ask
// about the same work replaced it or was answered. (Scopes that expired,
// members that are gone and ship asks whose work is on the base already are
// stale-asks.ts's.)
//
// Retiring only removes the question: engine.retire closes the ask as
// `retired` with a plain reason, and an adopted decision is withdrawn with no
// answer. Nothing is chosen, approved, shipped, discarded or let go, no grant
// is used or made, and the task stays exactly as it was (its history keeps
// the decision, with the reason). Today lists what retired in the last week.
//
// Harbormaster's own records are read on every pass. GitHub is asked only
// from a render (refresh), at most once every RECHECK_MS per pull request,
// in batches, and in the background: until it answers, and whenever it fails,
// the card stays. A pull request retired because it was closed is asked
// about again, at most once every REOPEN_RECHECK_MS, for REOPEN_WATCH_MS:
// reopened, its task needs the owner again (a fresh ask or row; the retired
// ask stays retired).
import { isMergeAsk, isShipScopeAsk, type Ask, type RetiredRow } from "../../contract-team.ts";
import type { Decision, Task } from "../store.ts";
import { parsePullRequestUrl, pullRequestStates, type PullRequestState } from "../github.ts";
import { deliveringDecision } from "../decision-answers.ts";
import type { Runtime } from "../runtime.ts";
import type { TeamEngine } from "./engine.ts";
import { deliveryOf } from "./stale-asks.ts";
import { askTasks } from "./finished-asks.ts";
import { isRetentionWarning } from "./native-ask.ts";

/** How often GitHub is asked about one pull request, at most. */
export const RECHECK_MS = 2 * 60_000;
/** Recently retired keeps a week. */
export const RETIRED_SHOWN_MS = 7 * 24 * 3_600_000;
/** A pull request retired as closed is asked about again this often, at most... */
export const REOPEN_RECHECK_MS = 15 * 60_000;
/** ...for this long after it was retired. Then Team stops asking. */
export const REOPEN_WATCH_MS = 30 * 24 * 3_600_000;

export const RETIRED_TASK_SHIPPED = "This work already shipped, so this no longer needs you.";
export const RETIRED_TASK_CANCELLED = "This task was cancelled, so this no longer needs you.";
export const RETIRED_TASK_CLOSED = "This task was closed, so this no longer needs you.";
export const RETIRED_SANDBOX_DELETED = "Its sandbox was deleted, so there's nothing left to ship or let go.";
export const RETIRED_SUPERSEDED = "A newer ask about the same work replaced this one.";
export const RETIRED_SUPERSEDED_ANSWERED = "A newer ask about the same work was answered, so this one no longer needs you.";

const prName = (url: string) => {
  const number = parsePullRequestUrl(url)?.number;
  return number ? `PR #${number}` : "Its pull request";
};
/** "PR #112 was merged", "PR #112 was closed without merging", or both kinds for several. */
export function retiredPullRequests(states: readonly { url: string; state: "MERGED" | "CLOSED" }[]): string {
  const names = (state: "MERGED" | "CLOSED") => states.filter((s) => s.state === state).map((s) => prName(s.url));
  const list = (items: string[]) => (items.length > 1 ? `${items.slice(0, -1).join(", ")} and ${items.at(-1)}` : items[0]);
  const merged = names("MERGED");
  const closed = names("CLOSED");
  const said = [
    merged.length ? `${list(merged)} ${merged.length > 1 ? "were" : "was"} merged` : null,
    closed.length ? `${list(closed)} ${closed.length > 1 ? "were" : "was"} closed without merging` : null,
  ].filter(Boolean);
  return `${said.join(", and ")}, so this no longer needs you.`;
}

/** A decision about merging (not one that says something merged). */
const MERGE = /\bmerge\b/i;
const SHIP = /\bship\b/i;
const PR_LINK = /https:\/\/github\.com\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+\/pull\/[1-9]\d{0,9}\b/g;
const PR_NUMBER = /(?:\bPRs?\s*#?|\bpull requests?\s*#?|(?<![\w/&])#)([1-9]\d{0,6})\b/gi;
const oneLine = (text: string | null | undefined) => (text ?? "").replace(/\s+/g, " ").trim();

/** What an ask is about: the kind of question, and the tasks and pull requests it names. */
export interface AskSubject {
  /** Asks with the same kind and targets ask the same thing (a newer one replaces an older one). */
  kind: string;
  tasks: string[];
  prs: string[];
  /** Housekeeping: the "Ship or let go" warning before a stopped sandbox is deleted. */
  retention: boolean;
}

/** The facts a pass reads: Harbormaster's records, and what GitHub last said. */
export interface RelevanceFacts {
  task(id: string): Task | null;
  /** Its stopped sandbox was deleted (BoatService.sandboxGone). */
  sandboxGone(task: Task): boolean;
  /** Shipped, closed or neither, as stale-asks.ts's deliveryOf reads it. */
  delivered(task: Task): "shipped" | "closed" | null;
  /** Where a pull request stands: Harbormaster's merge first, then GitHub's last answer; null: not known. */
  pullRequest(url: string): PullRequestState | null;
}

/**
 * The pull requests a decision about merging names: GitHub links in its
 * words, and "PR #112" (or "#112") as one of its tasks', its orchestrator's
 * tasks' or its project's only repository's pull request. A number nothing
 * resolves is left out, never guessed.
 */
export function decisionPullRequests(
  decision: Pick<Decision, "question" | "context" | "shortLabel">,
  known: readonly string[],
  repo: string | null,
): string[] {
  const text = [decision.shortLabel, decision.question, decision.context].filter(Boolean).join("\n");
  const urls = new Set<string>();
  for (const link of text.match(PR_LINK) ?? []) {
    const pr = parsePullRequestUrl(link);
    if (pr) urls.add(pr.url);
  }
  const prs = known.flatMap((url) => parsePullRequestUrl(url) ?? []);
  for (const match of text.matchAll(PR_NUMBER)) {
    const number = Number(match[1]);
    const found = prs.filter((pr) => pr.number === number);
    if (found.length === 1) urls.add(found[0].url);
    else if (!found.length && repo) {
      const pr = parsePullRequestUrl(`https://github.com/${repo}/pull/${number}`);
      if (pr) urls.add(pr.url);
    }
  }
  return [...urls].sort();
}

/**
 * A pull request Team retired an ask or a Your move row for because it was
 * closed (team setting `reopenWatch`). While it's watched, GitHub is asked
 * about it now and then; once it says open again, `reopenedAt` is set: the
 * retired ask no longer hides its task (the mirror raises a fresh Review ask,
 * Your move shows its task again), and a retired row leaves `retiredRows`.
 * The ask itself stays retired.
 */
export interface ReopenWatch {
  url: string;
  /** When it was retired. */
  at: string;
  askId: string | null;
  /** A retired Your move row: its key and the readiness it belonged to. */
  rowKey: string | null;
  since: string | null;
  reopenedAt: string | null;
}
const watchList = (engine: Pick<TeamEngine, "store">) => engine.store.setting<ReopenWatch[]>("reopenWatch", []);
/** Retired asks whose closed pull request was reopened since: they no longer hide their task. */
export const reopenedAsks = (engine: Pick<TeamEngine, "store">) =>
  new Set(watchList(engine).flatMap((w) => (w.reopenedAt && w.askId ? [w.askId] : [])));

/**
 * The relevance check's pure part: why this ask no longer needs the owner,
 * or null. Every target must say so (a decision about two tasks waits while
 * one still may need it); nothing unknown counts.
 *
 * - Its tasks all closed: cancelled, shipped (or merged), or closed.
 * - A ship decision, or the "Ship or let go" warning: its tasks' work all on
 *   the base already. The warning also goes once its sandbox was deleted.
 * - A Review ask, or a decision about merging: its pull requests all merged
 *   or closed on GitHub.
 *
 * A Team ship ask is stale-asks.ts's, and a Review ask whose task closed is
 * the mirror's; both are left alone here.
 */
export function retireReason(ask: Ask, subject: AskSubject, facts: RelevanceFacts): string | null {
  return retirement(ask, subject, facts)?.reason ?? null;
}
/** retireReason, and the pull requests it retires for because they were closed (watched for a reopen). */
function retirement(ask: Ask, subject: AskSubject, facts: RelevanceFacts): { reason: string; closed: string[] } | null {
  const reason = (text: string | null) => (text ? { reason: text, closed: [] } : null);
  const tasks = subject.tasks.map((id) => facts.task(id));
  const known = tasks.length > 0 && tasks.every((task): task is Task => task !== null);
  const decision = ask.legacyDecisionId !== null;
  if (decision && known) {
    const closed = tasks.every((task) => task!.status === "done" || task!.status === "cancelled");
    if (closed) {
      if (tasks.every((task) => task!.status === "cancelled")) return reason(RETIRED_TASK_CANCELLED);
      const merged = tasks.flatMap((task) => (task!.delivery === "pr" && task!.prUrl && facts.pullRequest(task!.prUrl) === "MERGED" ? [task!.prUrl] : []));
      if (merged.length === tasks.length) return reason(retiredPullRequests(merged.map((url) => ({ url, state: "MERGED" }))));
      return reason(tasks.every((task) => facts.delivered(task!) === "shipped") ? RETIRED_TASK_SHIPPED : RETIRED_TASK_CLOSED);
    }
    if ((subject.retention || subject.kind === "ship") && tasks.every((task) => facts.delivered(task!) === "shipped"))
      return reason(RETIRED_TASK_SHIPPED);
    if (subject.retention && tasks.every((task) => facts.sandboxGone(task!))) return reason(RETIRED_SANDBOX_DELETED);
  }
  if (subject.kind === "merge" && subject.prs.length) {
    const states = subject.prs.map((url) => ({ url, state: facts.pullRequest(url) }));
    if (states.every((s): s is { url: string; state: "MERGED" | "CLOSED" } => s.state === "MERGED" || s.state === "CLOSED"))
      return { reason: retiredPullRequests(states), closed: states.filter((s) => s.state === "CLOSED").map((s) => s.url) };
  }
  return null;
}

const LIVE = new Set<Ask["state"]>(["open", "confirming", "verifying"]);
/** The same targets: every task and pull request, no more and no fewer (a standing ask over two tasks asks something else). */
const sameTargets = (newer: AskSubject, older: AskSubject) => {
  const key = (subject: AskSubject) => JSON.stringify([[...new Set(subject.tasks)].sort(), [...new Set(subject.prs)].sort()]);
  return older.tasks.length + older.prs.length > 0 && key(newer) === key(older);
};

/** A newer ask that can replace an older one: open or answered, and not in a hold. Mid-confirm, verifying or closed otherwise, it can't. */
const replaces = (ask: Ask) => (ask.state === "open" || ask.state === "answered") && !ask.after.heldUntil;

/**
 * Open asks a newer ask about the same work replaces: the same kind (verb
 * and action, or a decision's kind and its words), and the same tasks and
 * pull requests. The older one must be open, and the newer one open or
 * answered: a confirm in progress or a check that runs finishes first (a
 * cancelled confirm is open again, and replaces the older one then), and
 * one that was withdrawn, expired, superseded or retired replaces nothing.
 * Both must be in the same chat: the ask's own for a Team ask, the
 * orchestrator's for an adopted decision, which replaces only adopted
 * decisions (Team asks only Team asks). A chat that isn't known never
 * replaces anything, nor is replaced. The newer ask's id, by the older's;
 * an answered one first, when there are both.
 */
export function supersededAsks(
  asks: readonly { ask: Ask; subject: AskSubject; at: string; thread: string | null }[],
): Map<string, string> {
  const replaced = new Map<string, string>();
  for (const older of asks) {
    if (older.ask.state !== "open" || older.ask.after.heldUntil || older.thread === null) continue;
    const newer = asks.filter(
      (other) =>
        other !== older &&
        replaces(other.ask) &&
        other.subject.kind === older.subject.kind &&
        (other.ask.legacyDecisionId === null) === (older.ask.legacyDecisionId === null) &&
        other.thread === older.thread &&
        Date.parse(other.at) > Date.parse(older.at) &&
        sameTargets(other.subject, older.subject),
    );
    const by = newer.find((other) => other.ask.state === "answered") ?? newer[0];
    if (by) replaced.set(older.ask.id, by.ask.id);
  }
  return replaced;
}

type Lookup = (urls: string[], signal?: AbortSignal) => Promise<Map<string, PullRequestState>>;
/** An ask a pass reads: what it's about, when it was asked, and in which chat (null: not known). */
type Entry = { ask: Ask; subject: AskSubject; at: string; thread: string | null; decision: Decision | null };

/**
 * The re-check for one Team runtime. `pass` reads Harbormaster's records and
 * GitHub's cached answers and retires what no longer needs the owner (Team
 * prepares on every render and every monitor sweep, so task and sandbox
 * events reach it at once). `refresh`, from a render only, asks GitHub about
 * the pull requests the last pass named, at most once every RECHECK_MS each,
 * batched, in the background; `changed` runs when an answer can retire
 * something, so the next pass does.
 */
export function createRelevance(
  runtime: Pick<Runtime, "service"> & { projects?: Pick<Runtime["projects"], "get"> },
  engine: TeamEngine,
  options: { lookup?: Lookup; changed?: () => void; log?: (text: string) => void } = {},
) {
  const { service } = runtime;
  const lookup = options.lookup ?? pullRequestStates;
  /** GitHub's last answer per pull request, and when it was asked (a failure is remembered as null, to wait). */
  const answers = new Map<string, { state: PullRequestState | null; at: number }>();
  /** The pull requests the last pass needed GitHub for. */
  let wanted = new Set<string>();
  /** Pull requests retired as closed, still watched for a reopen (asked about less often). */
  let watched = new Set<string>();
  let running: Promise<void> | null = null;
  const now = () => engine.now().getTime();

  function facts(): RelevanceFacts & { merged(url: string): boolean } {
    const tasks = new Map<string, Task | null>();
    const task = (id: string) => {
      if (!tasks.has(id)) tasks.set(id, service.store.get(id));
      return tasks.get(id)!;
    };
    // Harbormaster merged it: its task's merge event (merge.ts writes it once GitHub said MERGED).
    const byPr = new Map<string, boolean>();
    const merged = (url: string) => {
      if (!byPr.has(url)) {
        byPr.set(url, service.store.tasksWithPullRequest(url).some((id) => service.store.latestEvent(id, "merged") !== null));
      }
      return byPr.get(url)!;
    };
    return {
      task,
      merged,
      sandboxGone: (t) => service.sandboxGone(t),
      delivered: (t) => deliveryOf(service, t),
      pullRequest: (url) => {
        if (merged(url)) return "MERGED";
        wanted.add(url);
        return answers.get(url)?.state ?? null;
      },
    };
  }

  /** The kind of question an ask is, and the tasks and pull requests it names; null when it names none. */
  function subjectOf(ask: Ask, decision: Decision | null): AskSubject | null {
    if (decision) {
      const tasks = [...new Set([...decision.taskIds, ...(decision.askedByTaskId ? [decision.askedByTaskId] : [])])].sort();
      if (isRetentionWarning(decision)) return { kind: "ship-or-let-go", tasks, prs: [], retention: true };
      const label = oneLine(decision.shortLabel) || oneLine(decision.question);
      if (MERGE.test(label) || MERGE.test(oneLine(decision.question))) {
        const known = [
          ...tasks.flatMap((id) => service.store.get(id)?.prUrl ?? []),
          ...(decision.orchestratorThreadId ? threadPullRequests(decision.orchestratorThreadId) : []),
        ];
        const prs = decisionPullRequests(decision, known, projectRepo(decision.orchestratorThreadId));
        if (prs.length || tasks.length) return { kind: "merge", tasks, prs, retention: false };
      }
      if (!tasks.length) return null;
      if (SHIP.test(label)) return { kind: "ship", tasks, prs: [], retention: false };
      return { kind: `decide:${label.toLowerCase()}`, tasks, prs: [], retention: false };
    }
    if (isShipScopeAsk(ask)) return { kind: `${ask.verb}:ship`, tasks: [...ask.scope!.targets].sort(), prs: [], retention: false };
    if (isMergeAsk(ask)) {
      const task = service.store.get(ask.taskId);
      const pr = task?.prUrl ? parsePullRequestUrl(task.prUrl)?.url : null;
      return { kind: "merge", tasks: [ask.taskId], prs: pr ? [pr] : [], retention: false };
    }
    if (ask.scope) return { kind: `${ask.verb}:${ask.scope.actionClass}`, tasks: [...ask.scope.targets].sort(), prs: [], retention: false };
    return null;
  }

  /** An ask with what it's about, when, and the chat it asks in: an adopted decision's orchestrator, else the ask's own. */
  function entryOf(ask: Ask, decision: Decision | null): Entry | null {
    const subject = subjectOf(ask, decision);
    if (!subject) return null;
    return { ask, subject, decision, at: decision?.createdAt ?? ask.createdAt, thread: decision ? decision.orchestratorThreadId : ask.threadId };
  }

  /**
   * Answered asks that may replace one of these open ones: created after
   * the oldest open one in a known chat, and not in a hold. None is read
   * while no open ask could be replaced.
   */
  function answeredAfter(open: readonly Entry[]): Entry[] {
    const times = open
      .filter((s) => s.ask.state === "open" && !s.ask.after.heldUntil && s.thread !== null)
      .map((s) => Date.parse(s.at))
      .filter((at) => Number.isFinite(at));
    if (!times.length) return [];
    return engine.store.answeredAsksSince(new Date(Math.min(...times)).toISOString()).flatMap((ask) => {
      if (ask.after.heldUntil) return [];
      const decision = ask.legacyDecisionId ? service.store.decision(ask.legacyDecisionId) : null;
      if (ask.legacyDecisionId && !decision) return [];
      return entryOf(ask, decision) ?? [];
    });
  }

  /** Every pull request an orchestrator chat's tasks opened, read once a pass. */
  let byThread = new Map<string, string[]>();
  function threadPullRequests(threadId: string): string[] {
    if (!byThread.has(threadId))
      byThread.set(threadId, service.store.list({ orchestratorThreadId: threadId, limit: 1000 }).flatMap((t) => t.prUrl ?? []));
    return byThread.get(threadId)!;
  }
  /** The only repository of the project an orchestrator chat leads, for "PR #112" with no link. */
  let orchestrators: ReturnType<typeof service.store.orchestrators> | null = null;
  function projectRepo(threadId: string | null): string | null {
    if (!threadId || !runtime.projects) return null;
    const projectId = (orchestrators ??= service.store.orchestrators()).find((o) => o.threadId === threadId)?.projectId;
    const repos = projectId ? (runtime.projects.get(projectId)?.repos ?? []) : [];
    return repos.length === 1 ? repos[0].repo : null;
  }

  /**
   * Retire every ask that no longer needs the owner, and the Your move rows
   * of ready pull request tasks with no ask whose pull request merged or
   * closed. Returns the asks it retired.
   */
  function pass(): Ask[] {
    if (!engine.enabled()) return [];
    orchestrators = null;
    byThread = new Map();
    wanted = new Set();
    const read = facts();
    // Ready pull request tasks: their Merge rows in Your move may retire too (retireRows).
    const ready = service.store
      .list({ statuses: ["idle"], limit: 1000 })
      .filter((t) => t.role !== "review" && t.delivery === "pr" && t.prUrl && t.readyAt);
    const all = engine.store.liveAsks(ready.map((t) => t.id));
    const asks = all.filter((ask) => LIVE.has(ask.state) && !ask.after.heldUntil);
    const subjects: Entry[] = [];
    for (const ask of asks) {
      let decision: Decision | null = null;
      if (ask.legacyDecisionId) {
        decision = service.store.decision(ask.legacyDecisionId);
        // Closed already (the mirror replaces it), or an answer is on its way: leave it be.
        if (!decision || decision.status !== "open" || deliveringDecision(decision.id)) continue;
      }
      const entry = entryOf(ask, decision);
      if (entry) subjects.push(entry);
    }
    const reasons = new Map<string, { reason: string; closed?: string[]; detail: Record<string, unknown> }>();
    for (const { ask, subject } of subjects) {
      const why = retirement(ask, subject, read);
      if (why) reasons.set(ask.id, { ...why, detail: { cause: "relevance", tasks: subject.tasks, prs: subject.prs } });
    }
    // A newer open ask replaces an older one, and so does a newer answered one (only ever read here, never retired).
    const candidates = subjects.filter((s) => !reasons.has(s.ask.id));
    candidates.push(...answeredAfter(candidates));
    const states = new Map(candidates.map((s) => [s.ask.id, s.ask.state]));
    for (const [older, newer] of supersededAsks(candidates))
      if (!reasons.has(newer))
        reasons.set(older, {
          reason: states.get(newer) === "answered" ? RETIRED_SUPERSEDED_ANSWERED : RETIRED_SUPERSEDED,
          detail: { cause: "superseded", supersededBy: newer },
        });
    const retired: Ask[] = [];
    const watch: ReopenWatch[] = [];
    const stamp = new Date(now()).toISOString();
    for (const { ask, decision } of subjects) {
      const why = reasons.get(ask.id);
      if (!why) continue;
      try {
        retired.push(engine.retire(ask.id, ask.revision, why.reason, why.detail));
        // The native decision goes with it, unanswered: the overview and its lead's list stop asking too.
        if (decision) service.store.retireDecision(decision.id, why.reason);
        for (const url of why.closed ?? []) watch.push({ url, at: stamp, askId: ask.id, rowKey: null, since: null, reopenedAt: null });
      } catch (error) {
        options.log?.(`Team couldn't retire an ask (${error instanceof Error ? error.message : String(error)})`);
      }
    }
    const after = new Map([...all, ...retired].map((a) => [a.id, a]));
    watch.push(...retireRows(read, ready, [...after.values()]));
    watchClosed(watch);
    return retired;
  }

  /**
   * Add what this pass retired for closed pull requests to the watch, drop
   * what has been watched for REOPEN_WATCH_MS (the newest 500 at most), and
   * note which pull requests are still watched.
   */
  function watchClosed(added: readonly ReopenWatch[]) {
    const at = now();
    const kept = watchList(engine);
    const next = [...kept.filter((w) => at - Date.parse(w.at) < REOPEN_WATCH_MS), ...added].slice(-500);
    if (JSON.stringify(next) !== JSON.stringify(kept)) engine.store.saveSetting("reopenWatch", next);
    watched = new Set(next.filter((w) => !w.reopenedAt).map((w) => w.url));
  }

  /**
   * GitHub says a watched pull request is open again, after it was retired:
   * its task needs the owner again. A retired Merge row leaves retiredRows
   * (the row comes back); a retired ask is marked reopened, so it no longer
   * hides its task: the mirror raises a fresh Review ask and Your move shows
   * the task. The retired ask stays retired. Watching that one stops.
   */
  function noteReopened(states: ReadonlyMap<string, PullRequestState>, at: number): boolean {
    if (!engine.enabled()) return false;
    const list = watchList(engine);
    const reopened = list.filter(
      (w) => !w.reopenedAt && states.get(w.url) === "OPEN" && at >= Date.parse(w.at) && at - Date.parse(w.at) < REOPEN_WATCH_MS,
    );
    if (!reopened.length) return false;
    const stamp = new Date(at).toISOString();
    engine.store.saveSetting("reopenWatch", list.map((w) => (reopened.includes(w) ? { ...w, reopenedAt: stamp } : w)));
    const kept = rows();
    const back = kept.filter((row) => !reopened.some((w) => w.rowKey === row.key && w.since === row.since));
    if (back.length !== kept.length) engine.store.saveSetting("retiredRows", back);
    for (const w of reopened) watched.delete(w.url);
    return true;
  }

  /** Rows retired without an ask, kept in Team's settings; the newest 500, and only while they can still matter. */
  const rows = () => engine.store.setting<RetiredRow[]>("retiredRows", []);

  /**
   * A ready pull request task with no Review ask (ready before Team, say)
   * shows as Merge in Your move: once its pull request merged or closed on
   * GitHub, that row retires. The task stays ready, untouched; a new
   * readyAt brings the row back.
   */
  function retireRows(read: ReturnType<typeof facts>, ready: readonly Task[], asks: readonly Ask[]): ReopenWatch[] {
    // A task a live ask names shows as that ask, and one with a Review ask since it was ready goes by that ask.
    const asked = (task: Task) =>
      asks.some(
        (a) =>
          (LIVE.has(a.state) && (askTasks(a).includes(task.id) || a.taskId === task.id)) ||
          (isMergeAsk(a) && a.taskId === task.id && a.createdAt >= task.readyAt!),
      );
    const tasks = ready.filter((t) => !asked(t));
    const kept = rows();
    const watch: ReopenWatch[] = [];
    const at = now();
    const next = kept.filter((row) => at - Date.parse(row.at) < RETIRED_SHOWN_MS || tasks.some((t) => t.id === row.taskId && t.readyAt === row.since));
    for (const task of tasks) {
      if (next.some((row) => row.taskId === task.id && row.since === task.readyAt)) continue;
      const url = parsePullRequestUrl(task.prUrl!)?.url;
      const state = url ? read.pullRequest(url) : null;
      if (state !== "MERGED" && state !== "CLOSED") continue;
      next.push({
        key: `merge:${task.id}`,
        taskId: task.id,
        title: task.title.slice(0, 400),
        reason: retiredPullRequests([{ url: url!, state }]),
        at: new Date(at).toISOString(),
        since: task.readyAt!,
        threadId: task.threadId,
        prUrl: task.prUrl,
      });
      if (state === "CLOSED")
        watch.push({ url: url!, at: new Date(at).toISOString(), askId: null, rowKey: `merge:${task.id}`, since: task.readyAt!, reopenedAt: null });
    }
    const bounded = next.slice(-500);
    if (JSON.stringify(bounded) !== JSON.stringify(kept)) {
      engine.store.saveSetting("retiredRows", bounded);
      engine.changed();
    }
    return watch;
  }

  /**
   * Ask GitHub about the pull requests the last pass needed, in the
   * background: each at most once every RECHECK_MS (a watched one retired as
   * closed, once every REOPEN_RECHECK_MS), all of them in the same batched
   * calls. A lookup that fails keeps every card, and waits as long to try again.
   */
  function refresh(): Promise<void> | null {
    if (running) return running;
    const at = now();
    const waited = (url: string, ms: number) => !(at - (answers.get(url)?.at ?? -Infinity) < ms);
    const due = [
      ...[...wanted].filter((url) => waited(url, RECHECK_MS)),
      ...[...watched].filter((url) => !wanted.has(url) && waited(url, REOPEN_RECHECK_MS)),
    ];
    if (!due.length) return null;
    // Asked now, whatever comes back: a slow or failing GitHub is asked again only after RECHECK_MS.
    for (const url of due) answers.set(url, { state: answers.get(url)?.state ?? null, at });
    running = lookup(due)
      .then((states) => {
        let news = false;
        for (const url of due) {
          const state = states.get(url) ?? null;
          if (state && state !== "OPEN" && answers.get(url)?.state !== state) news = true;
          answers.set(url, { state, at });
        }
        if (noteReopened(states, at)) news = true;
        if (news) options.changed?.();
      })
      .catch((error) => {
        options.log?.(`Team couldn't read pull requests on GitHub (${error instanceof Error ? error.message : String(error)}); their cards stay`);
      })
      .finally(() => {
        running = null;
      });
    return running;
  }

  /** Rows retired in the last week, newest first, for Today's Recently retired. */
  function recentRows(): RetiredRow[] {
    const at = now();
    return rows()
      .filter((row) => at - Date.parse(row.at) < RETIRED_SHOWN_MS)
      .sort((a, b) => b.at.localeCompare(a.at));
  }

  return { pass, refresh, recentRows, rows, pending: () => running };
}
export type Relevance = ReturnType<typeof createRelevance>;
