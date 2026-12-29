// Your move (SPEC §5.9, §10.2): one list of everything waiting on the owner.
//
// Pure: it reads plain records and never acts. The Team runtime feeds it the
// ledgers that already exist (Team asks, Harbormaster's open decisions, the
// overview's ready and needs-you tasks across every orchestrator, and the last
// setup reading); Today draws the rows, and the chief's tile and the nav badge
// count them. Nothing here keeps state of its own.
import {
  becauseText,
  type Ask,
  type Assignment,
  type Member,
  type YourMoveItem,
} from "../../contract-team.ts";
import { decisionRecommended, recommendationBecause } from "../../decision-choice.ts";
import { isRetentionWarning, nativeAskText } from "./native-ask.ts";
import { askTasks } from "./finished-asks.ts";

/** An open task as the overview board sees it (src/board.ts, toTaskDto). */
export interface YourMoveTask {
  id: string;
  title: string;
  role: string;
  threadId: string | null;
  orchestratorThreadId: string | null;
  /** The orchestrator project the task runs for (Task.boatProject). */
  projectId: string | null;
  prUrl: string | null;
  baseBranch: string | null;
  /** In the overview's Ready to review group. */
  ready: boolean;
  /** Unshipped work after its turn finished: the Ship button shows. */
  canShip: boolean;
  /** Harbormaster's public status says it needs the owner (publicStatus.needsYou). */
  needsYou: boolean;
  /** The public status label and reason, for the row and its tooltip. */
  label: string;
  reason: string | null;
  /** Broken or failed: the error, read for an expired sign-in. */
  broken: boolean;
  error: string | null;
  /** When it started waiting: readyAt, else finishedAt, else updatedAt. */
  at: string;
  /** Its project ships automatically now (auto delivery): no Ship or Merge row, the plugin does it. */
  autoShips?: boolean;
}
/**
 * A recent automatic ship or merge, or one that failed (src/auto-ship.ts's
 * audit); by "chief": one the owner approved in the chief's chat (§5.13).
 */
export interface YourMoveAutoShip {
  id: string;
  kind: "shipped" | "merged" | "failed";
  by?: string;
  projectId: string;
  taskId: string | null;
  title: string | null;
  at: string;
  baseBranch: string | null;
  head: string | null;
  prUrl: string | null;
  reviewTaskId: string | null;
  detail: string | null;
  orchestratorThreadId: string | null;
  /** Undo can revert it (a push with its base on record, a merge with its pull request); absent: as before, yes. */
  undoable?: boolean;
}
/** A project's proposed checks, waiting for the owner's approval (src/check-proposals.ts). */
export interface YourMoveCheckProposal {
  id: string;
  projectId: string;
  projectName: string;
  /** How many checks it sets (0: back to package.json's), for the row's detail. */
  names: string[];
  at: string;
}
/** An open Harbormaster decision (boat_needs_you, wake retries, retention warnings). */
export interface YourMoveDecision {
  id: string;
  orchestratorThreadId: string | null;
  question: string;
  shortLabel?: string | null;
  context?: string | null;
  taskIds: string[];
  askedByTaskId?: string | null;
  createdAt: string;
  /** Its options and recommendation, as the overview's card offers them. */
  options?: string[];
  optionDetails?: { label: string; recommended?: boolean }[] | null;
  recommendation?: string;
}
/** A blocker outside any task, such as a missing sign-in in Harbormaster's setup. */
export interface YourMoveBlocker {
  key: string;
  title: string;
  detail: string | null;
  at: string;
  open: "sign-in" | "thread";
  threadId: string | null;
}
/** A real orchestrator: its chat and the project it leads. */
export interface YourMoveProject {
  threadId: string;
  projectId: string | null;
  projectName: string | null;
}
export interface YourMoveSources {
  members: Member[];
  asks: Ask[];
  assignments?: Assignment[];
  decisions?: YourMoveDecision[];
  tasks?: YourMoveTask[];
  blockers?: YourMoveBlocker[];
  projects?: YourMoveProject[];
  autoShips?: YourMoveAutoShip[];
  /** Projects' proposed checks waiting for the owner's approval. */
  checkProposals?: YourMoveCheckProposal[];
  /** Asks whose work is already done (src/team/finished-asks.ts): no row. */
  finishedAsks?: readonly string[];
  /** Task rows Harbormaster retired (src/team/relevance.ts): no row while the task is as it was then. */
  retiredRows?: readonly { taskId: string; since: string }[];
  /** Retired asks whose closed pull request reopened since: they no longer hide their task (relevance.ts reopenedAsks). */
  reopenedAsks?: readonly string[];
}

const LIVE = new Set<Ask["state"]>(["open", "confirming", "verifying"]);
/** Setup checks that are a sign-in or a credential the owner has to fix. */
export const SIGN_IN_CHECKS = new Set([
  "signed-in",
  "agents",
  "boat-credentials",
  "github",
  "gh",
]);

/**
 * A task that stopped because a sign-in ran out: the owner signs in again,
 * nobody else can. Only a provider's own sign-in words count (Claude Code's
 * "Please run /login", "OAuth token has expired", "codex login", gh's "gh auth
 * login"): a bare 401, "unauthorized" or "authentication failed" can be a
 * repository refusing access, which isn't a sign-in (see refusedAccess). Null
 * for anything else. Words only, never the error itself (errors can carry ids
 * and paths).
 */
export function expiredSignIn(error: string | null): string | null {
  if (!error) return null;
  if (/gh auth login|not logged in(to)? (to )?any github hosts?/i.test(error))
    return "GitHub sign-in expired";
  if (
    /please (run )?\/login|oauth token (has )?expired|\b(claude|codex) (auth )?login\b|not (logged|signed) in\b|(sign|log)(ged)?[- ]?in (has )?expired|(sign|log) in again/i.test(
      error,
    )
  )
    return "Sign-in expired";
  return null;
}

/**
 * A task that stopped on refused access that isn't a provider sign-in: a
 * repository or service said 401, 403, unauthorized, forbidden, permission
 * denied or authentication failed. The owner grants access; the row says so
 * without echoing the error.
 */
export function refusedAccess(error: string | null): boolean {
  return (
    !!error &&
    expiredSignIn(error) === null &&
    /\b40[13]\b|unauthori[sz]ed|forbidden|permission denied|access denied|not authori[sz]ed|authentication (failed|error|required)|bad credentials|invalid (api key|token|credentials)|could not read username/i.test(
      error,
    )
  );
}

/**
 * A decision's options as Decide buttons, recommended first, with the same
 * recommendation the overview's card finds. None (the row opens its chat)
 * when it has no options of its own, or more or longer ones than a row fits:
 * a row never offers a cut-down choice.
 */
export function decisionOptions(decision: YourMoveDecision): {
  options: string[];
  recommended: string | null;
  recommendedBecause: string;
} {
  const options = [...new Set(decision.options ?? [])].filter(Boolean);
  if (!options.length || options.length > 8 || options.some((o) => o.length > 200))
    return { options: [], recommended: null, recommendedBecause: "" };
  const recommended = decisionRecommended({
    options,
    optionDetails: decision.optionDetails,
    recommendation: decision.recommendation ?? "",
  });
  const first = recommended && options.includes(recommended) ? recommended : null;
  return {
    options: first ? [first, ...options.filter((o) => o !== first)] : options,
    recommended: first,
    recommendedBecause: first
      ? becauseText(recommendationBecause(decision.recommendation ?? "", first)).slice(0, 160)
      : "",
  };
}

/**
 * Everything waiting on the owner, one row per thing:
 *
 * - every open, confirming or verifying Team ask (all verbs, all members);
 * - an open Harbormaster decision that no Team ask adopted;
 * - a task Ready to review with work to ship (Ship) or a pull request (Merge);
 * - a task whose status needs the owner (a provider key, logins left behind,
 *   a rental choice), or that stopped on an expired sign-in or on refused
 *   access;
 * - setup blockers passed in (a missing sign-in).
 *
 * Dedupe: a decision any Team ask adopted (legacyDecisionId) shows as that ask.
 * A task with a live Team ask, or named by an open decision, shows as that ask
 * or decision. Each task gives at most one row: Ship or Merge when it's ready,
 * else its problem. A task whose ask retired since it was ready, or whose row
 * Harbormaster retired (its pull request merged or closed), gives none: it
 * would ask the same question again.
 *
 * Each row carries an ask's due time, and whether it's housekeeping (the
 * "Ship or let go" warning before a stopped sandbox is deleted): Today and
 * the tray order and fold by them (web/team-asks-logic.ts).
 *
 * Order: the chief's group first, then each project lead's (by name); newest
 * first within a group.
 */
export function collectYourMove(sources: YourMoveSources): YourMoveItem[] {
  const members = sources.members.filter((m) => m.status !== "archived");
  const memberById = new Map(sources.members.map((m) => [m.id, m]));
  const chief = members.find((m) => m.kind === "lead") ?? null;
  const leads = members.filter((m) => m.kind === "project-lead");
  const leadByThread = new Map(
    leads.flatMap((m) => (m.homeThreadId ? [[m.homeThreadId, m] as const] : [])),
  );
  const leadByProject = new Map(
    leads.flatMap((m) =>
      m.orchestratorProjectId ? [[m.orchestratorProjectId, m] as const] : [],
    ),
  );
  const projects = sources.projects ?? [];
  const projectOfThread = new Map(projects.map((p) => [p.threadId, p.projectId]));
  const projectName = new Map(
    projects.flatMap((p) =>
      p.projectId && p.projectName ? [[p.projectId, p.projectName] as const] : [],
    ),
  );
  const assignmentById = new Map(
    (sources.assignments ?? []).map((a) => [a.id, a]),
  );
  const leadFor = (threadId: string | null, projectId: string | null = null) =>
    leadByThread.get(threadId ?? "") ??
    leadByProject.get(projectOfThread.get(threadId ?? "") ?? projectId ?? "") ??
    chief;
  const projectOf = (lead: Member | null) =>
    lead?.kind === "project-lead" && lead.orchestratorProjectId
      ? (projectName.get(lead.orchestratorProjectId) ?? null)
      : null;
  /** A specialist's ask sits with the lead that asked for the work, else the chief. */
  const leadForAsk = (ask: Ask, asker: Member | undefined) => {
    if (asker?.kind === "lead" || asker?.kind === "project-lead") return asker;
    const requester = memberById.get(
      assignmentById.get(ask.assignmentId ?? "")?.requester ?? "",
    );
    return requester?.kind === "project-lead" ? requester : chief;
  };
  const items: YourMoveItem[] = [];
  const base = {
    askId: null,
    taskId: null,
    decisionId: null,
    threadId: null,
    baseBranch: null,
    prUrl: null,
    detail: null,
    open: null,
    options: [] as string[],
    recommended: null,
    recommendedBecause: "",
    autoShipId: null,
    projectId: null,
    proposalId: null,
    due: null,
    housekeeping: false,
  };

  const finished = new Set(sources.finishedAsks ?? []);
  const live = sources.asks.filter((a) => LIVE.has(a.state) && !finished.has(a.id));
  for (const ask of live) {
    const asker = memberById.get(ask.memberId);
    const lead = leadForAsk(ask, asker);
    items.push({
      ...base,
      key: `ask:${ask.id}`,
      kind: "ask",
      title: ask.title,
      asker: asker?.name ?? "Team",
      memberId: ask.memberId,
      leadId: lead?.id ?? null,
      project: projectOf(lead),
      at: ask.createdAt,
      askId: ask.id,
      taskId: ask.taskId,
      threadId: ask.threadId,
      due: ask.due,
      // An adopted warning's question is its context's first paragraph (native-ask.ts nativeContext).
      housekeeping: !!ask.legacyDecisionId && isRetentionWarning({ question: ask.context.split("\n\n")[0] ?? "" }),
    });
  }

  // An adopted decision is its Team ask, whatever state that ask is in.
  const adopted = new Set(
    sources.asks.flatMap((a) => (a.legacyDecisionId ? [a.legacyDecisionId] : [])),
  );
  const decisions = (sources.decisions ?? []).filter((d) => !adopted.has(d.id));
  // A task an ask is about shows once, as that ask: a ship ask's every
  // target, a Review ask's pull request task.
  const linked = new Set<string>([
    ...live.flatMap((a) => askTasks(a)),
    ...(sources.decisions ?? []).flatMap((d) => [
      ...d.taskIds,
      ...(d.askedByTaskId ? [d.askedByTaskId] : []),
    ]),
  ]);
  // Retired since the task was ready: the same question, which no longer needs the owner.
  const reopened = new Set(sources.reopenedAsks ?? []);
  const retired = sources.asks.filter((a) => a.state === "retired" && !reopened.has(a.id));
  const retiredSince = (task: YourMoveTask) =>
    retired.some((a) => (askTasks(a).includes(task.id) || a.taskId === task.id) && a.createdAt >= task.at) ||
    (sources.retiredRows ?? []).some((row) => row.taskId === task.id && row.since === task.at);
  const taskTitles = new Map((sources.tasks ?? []).map((t) => [t.id, t.title]));
  for (const decision of decisions) {
    const lead = leadFor(decision.orchestratorThreadId);
    // The same concise title an adopted decision gets; the full question and
    // context line are the row's detail, for its tooltip and label.
    const text = nativeAskText(
      { question: decision.question, context: decision.context ?? null, shortLabel: decision.shortLabel ?? null },
      taskTitles.get(decision.askedByTaskId ?? decision.taskIds[0] ?? "") ?? null,
    );
    items.push({
      ...base,
      ...decisionOptions(decision),
      key: `decision:${decision.id}`,
      kind: "decision",
      title: text.title,
      asker: lead?.name ?? "Harbormaster",
      memberId: lead?.id ?? null,
      leadId: lead?.id ?? null,
      project: projectOf(lead),
      at: decision.createdAt,
      decisionId: decision.id,
      threadId: decision.orchestratorThreadId,
      detail: text.context || null,
      open: decision.orchestratorThreadId ? "thread" : null,
      housekeeping: isRetentionWarning(decision),
    });
  }

  for (const task of sources.tasks ?? []) {
    if (task.role === "review" || linked.has(task.id) || retiredSince(task)) continue;
    const lead = leadFor(task.orchestratorThreadId, task.projectId);
    const row = {
      ...base,
      asker: lead?.name ?? "Harbormaster",
      memberId: lead?.id ?? null,
      leadId: lead?.id ?? null,
      project: projectOf(lead),
      at: task.at,
      taskId: task.id,
      threadId: task.threadId,
      baseBranch: task.baseBranch,
      prUrl: task.prUrl,
    };
    // A project that ships automatically raises no Ship or Merge: the plugin
    // does it after the independent review (only a failure reaches the owner).
    if (task.ready && task.autoShips && (task.canShip || task.prUrl)) continue;
    if (task.ready && task.canShip) {
      items.push({
        ...row,
        key: `ship:${task.id}`,
        kind: "ship",
        title: task.title,
        detail: `Ready to ship to ${task.baseBranch ?? "main"}`,
      });
      continue;
    }
    if (task.ready && task.prUrl) {
      items.push({
        ...row,
        key: `merge:${task.id}`,
        kind: "merge",
        title: task.title,
        detail: "Ready to merge",
      });
      continue;
    }
    // Only a task that stopped on it: access trouble a running task got past
    // doesn't wait on the owner.
    const signIn = task.broken ? expiredSignIn(task.error) : null;
    const access = task.broken && !task.needsYou && refusedAccess(task.error);
    if (task.needsYou || signIn || access) {
      items.push({
        ...row,
        key: `blocker:task:${task.id}`,
        kind: "blocker",
        title: `${signIn ?? (access ? "Needs access" : task.label)}: ${task.title}`,
        detail: signIn
          ? "Sign in again, then continue the task."
          : access
            ? "It stopped when access was refused. Open its chat to see what it needs."
            : (task.reason ?? null),
        open: task.threadId ? "thread" : "task",
      });
    }
  }

  // Shipped automatically or with the owner's OK (Undo), and a ship that failed.
  for (const entry of sources.autoShips ?? []) {
    const lead = leadFor(entry.orchestratorThreadId, entry.projectId);
    const row = {
      ...base,
      asker: lead?.name ?? "Harbormaster",
      memberId: lead?.id ?? null,
      leadId: lead?.id ?? null,
      project: projectOf(lead),
      at: entry.at,
      taskId: entry.taskId,
      threadId: entry.orchestratorThreadId,
      baseBranch: entry.baseBranch,
      prUrl: entry.prUrl,
      // Undo only where it can revert it (a ship whose base wasn't recorded can't be).
      autoShipId: entry.kind !== "failed" && entry.undoable === false ? null : entry.id,
      projectId: entry.projectId,
    };
    const title = entry.title ?? "a task";
    // Approved by the owner in the chief's chat, rather than by a policy.
    const chief = entry.by === "chief";
    if (entry.kind === "failed") {
      // Under the owner's OK (in the chief's chat, or their own: chat, tray or Ship click), not the auto-ship policy.
      const owners = chief || entry.by === "chat";
      items.push({ ...row, key: `blocker:auto:${entry.id}`, kind: "blocker", title: `${owners ? "Ship failed" : "Auto-ship failed"}: ${title}`, detail: entry.detail, open: entry.orchestratorThreadId ? "thread" : "task" });
      continue;
    }
    const pr = entry.prUrl?.match(/\/pull\/(\d+)/)?.[1];
    // A ship under the owner's own OK (their chat, tray or Ship click) says where they gave it.
    const own = entry.by === "chat";
    const said = chief ? "; you OK'd it in the chief's chat" : own ? `; ${entry.detail ?? "you OK'd it"}` : "";
    const reviewed = entry.reviewTaskId ? ` after independent review ${entry.reviewTaskId}` : own ? "" : " after independent review";
    items.push({
      ...row,
      key: `shipped:${entry.id}`,
      kind: "shipped",
      title: `${chief || own ? "Shipped with your OK" : "Shipped automatically"}: ${title}`,
      detail: entry.kind === "merged"
        ? `Merged ${pr ? `PR #${pr}` : "its pull request"} into ${entry.baseBranch ?? "its base"}${reviewed}${said}`
        : `Pushed ${entry.head?.slice(0, 7) ?? "its commits"} to ${entry.baseBranch ?? "its base"}${reviewed}${said}`,
    });
  }

  // A project's proposed checks: the owner's own words in the chief's chat apply them, naming the proposal's id
  // (its exact commands are on the row, to read). With its project's lead (by the project's orchestrator chat),
  // else the chief; Open goes to the chief's chat.
  const threadOfProject = new Map(projects.flatMap((p) => (p.projectId ? [[p.projectId, p.threadId] as const] : [])));
  for (const proposal of sources.checkProposals ?? []) {
    const lead = leadFor(threadOfProject.get(proposal.projectId) ?? null, proposal.projectId);
    items.push({
      ...base,
      key: `checks:${proposal.id}`,
      kind: "checks",
      title: `Checks proposed for ${proposal.projectName}`,
      asker: lead?.name ?? "Harbormaster",
      memberId: lead?.id ?? null,
      leadId: lead?.id ?? null,
      project: proposal.projectName,
      at: proposal.at,
      detail: `${proposal.names.length ? `It would run ${proposal.names.join(", ")}` : "It would run the approved commit's package.json scripts again"}. To apply it, tell ${chief?.name ?? "the chief"} "Approve checks ${proposal.id}"`,
      threadId: chief?.homeThreadId ?? null,
      open: chief?.homeThreadId ? "thread" : null,
      projectId: proposal.projectId,
      proposalId: proposal.id,
    });
  }

  for (const blocker of sources.blockers ?? []) {
    const lead = blocker.threadId ? leadFor(blocker.threadId) : chief;
    const system = blocker.open === "sign-in";
    items.push({
      ...base,
      key: blocker.key,
      kind: "blocker",
      title: blocker.title,
      asker: system ? "Harbormaster" : (lead?.name ?? "Harbormaster"),
      memberId: system ? null : (lead?.id ?? null),
      leadId: lead?.id ?? null,
      project: system ? null : projectOf(lead),
      at: blocker.at,
      threadId: blocker.threadId,
      detail: blocker.detail,
      open: blocker.open,
    });
  }

  // One row per key, in case a source repeats itself; text fits the contract.
  const clip = (text: string | null, max: number) =>
    text === null || text.length <= max ? text : text.slice(0, max - 1) + "…";
  const unique = [
    ...new Map(
      items.map((item) => [
        item.key,
        {
          ...item,
          title: clip(item.title.replace(/\s+/g, " ").trim(), 400)!,
          asker: clip(item.asker, 100)!,
          project: clip(item.project, 200),
          detail: clip(item.detail, 600),
        },
      ]),
    ).values(),
  ];
  const rank = (item: YourMoveItem) =>
    item.leadId !== null && item.leadId === chief?.id ? 0 : item.leadId ? 1 : 2;
  const leadName = (item: YourMoveItem) =>
    memberById.get(item.leadId ?? "")?.name ?? "";
  return unique.sort(
    (a, b) =>
      rank(a) - rank(b) ||
      leadName(a).localeCompare(leadName(b)) ||
      (a.leadId ?? "").localeCompare(b.leadId ?? "") ||
      Date.parse(b.at) - Date.parse(a.at) ||
      a.key.localeCompare(b.key),
  );
}
