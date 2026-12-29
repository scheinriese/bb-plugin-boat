// The relevance re-check (docs/team/SPEC.md §5.10): asks and adopted
// Harbormaster decisions that still wait on the owner although what they ask
// about no longer needs them. Its pull request merged or closed, its task
// shipped, was cancelled or closed, its sandbox was deleted, or a newer ask
// about the same work replaced it. (Scopes that expired, members that are
// gone and ship asks whose work is on the base already are stale-asks.ts's.)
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
// the card stays.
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

export const RETIRED_TASK_SHIPPED = "This work already shipped, so this no longer needs you.";
export const RETIRED_TASK_CANCELLED = "This task was cancelled, so this no longer needs you.";
export const RETIRED_TASK_CLOSED = "This task was closed, so this no longer needs you.";
export const RETIRED_SANDBOX_DELETED = "Its sandbox was deleted, so there's nothing left to ship or let go.";
export const RETIRED_SUPERSEDED = "A newer ask about the same work replaced this one.";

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
  const tasks = subject.tasks.map((id) => facts.task(id));
  const known = tasks.length > 0 && tasks.every((task): task is Task => task !== null);
  const decision = ask.legacyDecisionId !== null;
  if (decision && known) {
    const closed = tasks.every((task) => task!.status === "done" || task!.status === "cancelled");
    if (closed) {
      if (tasks.every((task) => task!.status === "cancelled")) return RETIRED_TASK_CANCELLED;
      const merged = tasks.flatMap((task) => (task!.delivery === "pr" && task!.prUrl && facts.pullRequest(task!.prUrl) === "MERGED" ? [task!.prUrl] : []));
      if (merged.length === tasks.length) return retiredPullRequests(merged.map((url) => ({ url, state: "MERGED" })));
      return tasks.every((task) => facts.delivered(task!) === "shipped") ? RETIRED_TASK_SHIPPED : RETIRED_TASK_CLOSED;
    }
    if ((subject.retention || subject.kind === "ship") && tasks.every((task) => facts.delivered(task!) === "shipped"))
      return RETIRED_TASK_SHIPPED;
    if (subject.retention && tasks.every((task) => facts.sandboxGone(task!))) return RETIRED_SANDBOX_DELETED;
  }
  if (subject.kind === "merge" && subject.prs.length) {
    const states = subject.prs.map((url) => ({ url, state: facts.pullRequest(url) }));
    if (states.every((s): s is { url: string; state: "MERGED" | "CLOSED" } => s.state === "MERGED" || s.state === "CLOSED"))
      return retiredPullRequests(states);
  }
  return null;
}

const LIVE = new Set<Ask["state"]>(["open", "confirming", "verifying"]);
/** The same targets: every task and pull request, no more and no fewer (a standing ask over two tasks asks something else). */
const sameTargets = (newer: AskSubject, older: AskSubject) => {
  const key = (subject: AskSubject) => JSON.stringify([[...new Set(subject.tasks)].sort(), [...new Set(subject.prs)].sort()]);
  return older.tasks.length + older.prs.length > 0 && key(newer) === key(older);
};

/**
 * Open asks a newer open ask about the same work replaces: the same kind
 * (verb and action, or a decision's kind and its words), and the same tasks
 * and pull requests. Both must be open: a confirm in progress or a check
 * that runs finishes first (a cancelled confirm is open again, and replaces
 * the older one then). Adopted decisions replace adopted decisions of the
 * same orchestrator, Team asks Team asks. The newer ask's id, by the older's.
 */
export function supersededAsks(
  asks: readonly { ask: Ask; subject: AskSubject; at: string; thread: string | null }[],
): Map<string, string> {
  const replaced = new Map<string, string>();
  for (const older of asks) {
    if (older.ask.state !== "open" || older.ask.after.heldUntil) continue;
    const newer = asks.find(
      (other) =>
        other !== older &&
        other.ask.state === "open" &&
        !other.ask.after.heldUntil &&
        other.subject.kind === older.subject.kind &&
        (other.ask.legacyDecisionId === null) === (older.ask.legacyDecisionId === null) &&
        other.thread === older.thread &&
        Date.parse(other.at) > Date.parse(older.at) &&
        sameTargets(other.subject, older.subject),
    );
    if (newer) replaced.set(older.ask.id, newer.ask.id);
  }
  return replaced;
}

type Lookup = (urls: string[], signal?: AbortSignal) => Promise<Map<string, PullRequestState>>;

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
    const subjects: { ask: Ask; subject: AskSubject; at: string; thread: string | null; decision: Decision | null }[] = [];
    for (const ask of asks) {
      let decision: Decision | null = null;
      if (ask.legacyDecisionId) {
        decision = service.store.decision(ask.legacyDecisionId);
        // Closed already (the mirror replaces it), or an answer is on its way: leave it be.
        if (!decision || decision.status !== "open" || deliveringDecision(decision.id)) continue;
      }
      const subject = subjectOf(ask, decision);
      if (subject)
        subjects.push({ ask, subject, decision, at: decision?.createdAt ?? ask.createdAt, thread: decision ? decision.orchestratorThreadId : null });
    }
    const reasons = new Map<string, { reason: string; detail: Record<string, unknown> }>();
    for (const { ask, subject } of subjects) {
      const reason = retireReason(ask, subject, read);
      if (reason) reasons.set(ask.id, { reason, detail: { cause: "relevance", tasks: subject.tasks, prs: subject.prs } });
    }
    for (const [older, newer] of supersededAsks(subjects.filter((s) => !reasons.has(s.ask.id))))
      if (!reasons.has(newer)) reasons.set(older, { reason: RETIRED_SUPERSEDED, detail: { cause: "superseded", supersededBy: newer } });
    const retired: Ask[] = [];
    for (const { ask, decision } of subjects) {
      const why = reasons.get(ask.id);
      if (!why) continue;
      try {
        retired.push(engine.retire(ask.id, ask.revision, why.reason, why.detail));
        // The native decision goes with it, unanswered: the overview and its lead's list stop asking too.
        if (decision) service.store.retireDecision(decision.id, why.reason);
      } catch (error) {
        options.log?.(`Team couldn't retire an ask (${error instanceof Error ? error.message : String(error)})`);
      }
    }
    const after = new Map([...all, ...retired].map((a) => [a.id, a]));
    retireRows(read, ready, [...after.values()]);
    return retired;
  }

  /** Rows retired without an ask, kept in Team's settings; the newest 500, and only while they can still matter. */
  const rows = () => engine.store.setting<RetiredRow[]>("retiredRows", []);

  /**
   * A ready pull request task with no Review ask (ready before Team, say)
   * shows as Merge in Your move: once its pull request merged or closed on
   * GitHub, that row retires. The task stays ready, untouched; a new
   * readyAt brings the row back.
   */
  function retireRows(read: ReturnType<typeof facts>, ready: readonly Task[], asks: readonly Ask[]) {
    // A task a live ask names shows as that ask, and one with a Review ask since it was ready goes by that ask.
    const asked = (task: Task) =>
      asks.some(
        (a) =>
          (LIVE.has(a.state) && (askTasks(a).includes(task.id) || a.taskId === task.id)) ||
          (isMergeAsk(a) && a.taskId === task.id && a.createdAt >= task.readyAt!),
      );
    const tasks = ready.filter((t) => !asked(t));
    const kept = rows();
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
    }
    const bounded = next.slice(-500);
    if (JSON.stringify(bounded) !== JSON.stringify(kept)) {
      engine.store.saveSetting("retiredRows", bounded);
      engine.changed();
    }
  }

  /**
   * Ask GitHub about the pull requests the last pass needed, in the
   * background: each at most once every RECHECK_MS, all of them in batched
   * calls. A lookup that fails keeps every card, and waits as long to try again.
   */
  function refresh(): Promise<void> | null {
    if (running) return running;
    const at = now();
    const due = [...wanted].filter((url) => !(at - (answers.get(url)?.at ?? -Infinity) < RECHECK_MS));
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
