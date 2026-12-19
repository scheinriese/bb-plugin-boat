// Owner consent for Harbormaster's owner-only guards (boat_ship, and merging
// a task's pull request) when Team is on. Consent comes
// only from the owner: their own typed turn or their tap, never from text an
// agent wrote. Three places count, and nothing else:
//
// - the owner's own words in the task's orchestrator chat since the work was
//   reported (runtime.chatApproval; in an auto project, their explicit
//   command to ship it, explicitChatOk);
// - the owner's own words in the chief's current home chat
//   (docs/team/SPEC.md §5.13): team_owner_approve checks bb's record of
//   their turn and that the whole message names the item, then stores an
//   approval bound to the head an independent review approved; the guard
//   accepts it while it's unused and that head is still the work, through
//   the final gate (src/team/consent-gate.ts) in the step that spends it
//   (src/team/chief-consent.ts, AutoShip.approvedShip);
// - a Team grant the owner confirmed in the tray, or approved by naming its
//   ask in the chief's chat.
//
// Another member's message, a relayed or quoted "the owner said …", a tool
// result and an agent's answer to its own ask are never consent: none of
// them can make a consent record, an approval or a confirmed grant. Each
// carries the owner's consent record (contract-consent.ts), which only the
// tray's UI handlers and team_owner_approve's check make; team_grant_use and
// the guards read the same record.
import type { Ask, Grant, Member, OwnerApproval, RepoHead, ShipWork } from "../../contract-team.ts";
import type { ApprovedWork } from "../auto-ship.ts";
import { assertConsentStillValid, consentProblem, leadContext, type ConsentContext } from "./consent-gate.ts";
import type { ShipPin } from "../providers/types.ts";
import { affirmative } from "../owner-intent.ts";
import { notOwnersTurn } from "../turn-origins.ts";
import type { Runtime } from "../runtime.ts";
import { TaskError } from "../service.ts";
import type { Task, TaskStore } from "../store.ts";
import { reviewState } from "../board.ts";
import { approvalOnHold, approvedCheck, movedHint, pinsFor, sameHeads, shipNote, shortSha, type HeadRead } from "../review-heads.ts";
import type { TeamEngine } from "./engine.ts";
import { CONSENT } from "./instructions.ts";
import { grantConsented } from "../../contract-consent.ts";

/** The §5.2 risk class that covers pushing to a base branch. */
export const SHIP_ACTION = "ship";

const WAITING = ["answered", "verifying"];

/**
 * One task and one use: Team reads the task's head when the owner confirms,
 * and the use must ship exactly that head. Anything else (several tasks or
 * uses) is a standing grant: each use must ship the head the task's latest
 * approving independent review recorded.
 */
export const perItem = (scope: { targets: readonly string[]; uses: number }) => scope.targets.length === 1 && scope.uses === 1;

/**
 * An approval said in the chief's chat, as the ship and merge guards use it
 * (AutoShip.approvedShip / approvedMerge), under `ctx`: the chief acting
 * within the owner's turn, or the task's lead acting later. Every check goes
 * through the final gate (src/team/consent-gate.ts), and spend() is the gate
 * and the spend in one synchronous step, called right before the push or
 * merge with nothing awaited in between.
 */
export function approvedWork(runtime: Pick<Runtime, "turnOrigins">, engine: TeamEngine, approval: OwnerApproval, ctx: ConsentContext): ApprovedWork {
  const subject = approval.consent.subject;
  if (subject.kind !== "ship" && subject.kind !== "merge") throw new Error("This approval isn't for a ship or merge");
  const not = subject.kind === "merge" ? "Not merged" : "Not shipped";
  return {
    id: approval.id,
    subject,
    writtenAt: ctx.writtenAt,
    problem: () => consentProblem(runtime, engine, ctx, approval.id),
    spend: () => {
      assertConsentStillValid(runtime, engine, ctx, approval.id, not);
      engine.spendApproval(approval.id, ctx.actorId);
    },
    settle: (outcome) => engine.settleApproval(approval.id, outcome),
  };
}

/**
 * The owner's OK said in the chief's chat for this task (§5.13), checked
 * from the task's orchestrator chat with Team on: its guard (the approving
 * review at the bound head, the checks, a pinned push, spent once), or null
 * when there's no live approval for it.
 */
function chiefApproved(runtime: Runtime, threadId: string | null | undefined, task: Task, signal?: AbortSignal): ShipConsent | null {
  const engine = runtime.team?.engine;
  const lead = engine?.enabled() && runtime.autoShip && threadId && threadId === task.orchestratorThreadId ? activeLead(engine, threadId) : null;
  if (!engine || !lead) return null;
  const approval = engine.liveApproval("ship", task.id);
  return approval ? runtime.autoShip!.approvedShip(task, approvedWork(runtime, engine, approval, leadContext(approval, lead.id)), signal) : null;
}

/**
 * The member whose home is this chat (the task's lead), only while it and
 * the chief are active: a lead the owner paused (Pause and revoke included)
 * uses no approval, as its grants go unused (findGuardGrant). Pausing either
 * also retires every unused approval said in the chief's chat
 * (TeamEngine.saveMember), and resuming revives none.
 */
export function activeLead(engine: TeamEngine, threadId: string): Member | null {
  const chief = engine.chief();
  if (!chief || chief.status !== "active" || chief.pauseRequested) return null;
  const member = engine.store.list("member").find((m) => m.homeThreadId === threadId && m.status !== "archived");
  return member && member.status === "active" && !member.pauseRequested ? member : null;
}

/** A refusal's reason, with why the owner's approval in the chief's chat didn't cover it (when there was one). */
const withChief = (reason: string, chief: ShipConsent | null) => (chief && !chief.ok ? `${reason}, and the owner's OK in the chief's chat no longer covers it (${chief.reason})` : reason);

/**
 * boat_ship and `bb boat task ship` on a pull request task: in a project that
 * ships automatically, auto-ship's merge (src/auto-ship.ts); otherwise, with
 * the owner's OK said in the chief's chat for it (Team on, from the task's
 * orchestrator chat), that approval's merge; else auto-ship's refusal.
 */
export async function mergeTask(runtime: Runtime, threadId: string | null | undefined, task: Task, signal?: AbortSignal): Promise<{ text: string; outcome: "merged" | "queued" }> {
  const auto = runtime.autoShip!;
  const engine = runtime.team?.engine;
  const lead = auto.target(task, threadId).kind !== "auto" && engine?.enabled() && threadId && threadId === task.orchestratorThreadId ? activeLead(engine, threadId) : null;
  if (engine && lead) {
    const approval = engine.liveApproval("merge", task.id);
    if (approval) return auto.approvedMerge(task, approvedWork(runtime, engine, approval, leadContext(approval, lead.id)), signal);
  }
  return auto.merge(task, threadId, signal);
}

/** The head the task's latest approving review recorded (BoatService.settleReview), or why there's none. */
export function reviewedHeads(store: Pick<TaskStore, "latestEvent" | "latestEventOf">, taskId: string): { ok: true; reviewId: string; heads: RepoHead[] } | { ok: false; reason: string } {
  const review = store.latestEvent(taskId, "review")?.text ?? null;
  if (reviewState(review) !== "approve") return { ok: false, reason: "the task's latest independent review hasn't approved it" };
  const reviewId = /^Review (\S+): /.exec(review!)?.[1];
  const recorded = store.latestEvent(taskId, "review-head");
  let parsed: { reviewId?: string; heads?: RepoHead[] | null; reason?: string | null } = {};
  try {
    parsed = recorded ? (JSON.parse(recorded.text) as typeof parsed) : {};
  } catch {
    parsed = {};
  }
  if (!reviewId || parsed.reviewId !== reviewId) return { ok: false, reason: "Harbormaster recorded no head for the task's latest approving review; request a new review" };
  if (!parsed.heads?.length) return { ok: false, reason: `the task's latest approving review has no head to ship (${parsed.reason ?? "unknown"}); request a new review` };
  if (approvalOnHold(store, taskId)) return { ok: false, reason: `a turn runs on the task: review ${reviewId}'s approval counts again only once that turn ends with the approved commits unchanged` };
  return { ok: true, reviewId, heads: parsed.heads };
}

/** The head this use must ship: the confirm's (one task, one use) or the latest approving review's. */
export function approvedHeads(store: Pick<TaskStore, "latestEvent" | "latestEventOf">, grant: Grant, taskId: string): { ok: true; heads: RepoHead[]; source: string } | { ok: false; reason: string } {
  if (perItem(grant)) {
    const work = grant.work?.find((w) => w.taskId === taskId && w.source === "sandbox");
    return work?.repos.length
      ? { ok: true, heads: work.repos, source: "the owner confirmed" }
      : { ok: false, reason: "the owner's Team grant has no confirmed head for it; raise a new ask" };
  }
  const reviewed = reviewedHeads(store, taskId);
  return reviewed.ok ? { ok: true, heads: reviewed.heads, source: `its approving review ${reviewed.reviewId} recorded` } : reviewed;
}

/** What differs between the approved heads and the ones read now, for the refusal. */
export function headChange(approved: readonly RepoHead[], now: readonly RepoHead[]): string {
  const changed = approved.find((repo) => !now.some((other) => other.path === repo.path && other.head === repo.head && other.branch === repo.branch));
  const current = changed ? now.find((other) => other.path === changed.path) : undefined;
  return changed ? `approved ${shortSha(changed.head)}, now ${current ? shortSha(current.head) : "missing"}` : "its repositories changed";
}

/**
 * Why a confirm can't show a task's commits, in plain words and with nothing
 * for the owner to fix by hand: Harbormaster already woke a stopped sandbox
 * (or tried to), so the one thing left is to try again.
 */
export function shipReadError(title: string, read: { stopped: boolean; woke: boolean }): string {
  if (read.stopped && !read.woke) return `Couldn't wake the sandbox of "${title}" to read its commits. Try again in a few minutes.`;
  if (read.woke) return `Couldn't read the commits of "${title}" in its sandbox, even after waking it. Try again in a minute.`;
  return `Couldn't read the commits of "${title}" in its sandbox. Try again in a minute.`;
}

/**
 * A ship ask's facts for its confirm, read by the plugin: the task's title and
 * base from Harbormaster, and its head from the sandbox (one task, one use) or
 * from its latest approving review (a standing grant). Never the agent's text.
 * `wake`: the confirm is opening or confirming, so a stopped sandbox is
 * resumed and read once more instead of sending the owner to resume it.
 */
export async function readShipWork(runtime: Pick<Runtime, "service">, ask: Ask, options: { wake?: boolean } = {}): Promise<ShipWork[]> {
  const scope = ask.scope!;
  const readAt = new Date().toISOString();
  const work: ShipWork[] = [];
  for (const target of scope.targets) {
    const task = runtime.service.store.get(target);
    if (!task) throw new Error(`Harbormaster has no task ${target}, so this ask can't be confirmed`);
    const baseBranch = task.baseBranch ?? "its base";
    if (perItem(scope)) {
      const read = options.wake
        ? await runtime.service.readHeadsAwake(task)
        : { heads: await runtime.service.readHeads(task), stopped: false, woke: false };
      const heads = read.heads;
      if (!heads) throw new Error(shipReadError(task.title, read));
      work.push({ taskId: task.id, title: task.title, baseBranch, repos: heads, source: "sandbox", readAt });
    } else {
      const reviewed = reviewedHeads(runtime.service.store, task.id);
      work.push({ taskId: task.id, title: task.title, baseBranch, repos: reviewed.ok ? reviewed.heads : [], source: "review", readAt });
    }
  }
  return work;
}

/**
 * A grant the owner confirmed for this member, action class and exact target,
 * still usable now, from an ask raised after the work last changed.
 * `reportedAt` is when the task's latest turn was reported in its chat (see
 * reportedAt below). An ask from before then (a follow-up, a conflict's rebase,
 * even one that only touched CHANGELOG.md) doesn't cover the new commits,
 * exactly as the chat check requires a new OK after a newer turn. Never
 * consumes anything.
 */
export function findGuardGrant(
  engine: TeamEngine,
  input: { memberId: string; actionClass: string; target: string; reportedAt: string | null },
): { ok: true; grant: Grant; ask: Ask } | { ok: false; reason: string } {
  // Times compare parsed: a scope's expiry keeps the format the asking agent wrote.
  const now = engine.now().getTime();
  const time = (at: string) => Date.parse(at);
  const member = engine.store.list("member").find((m) => m.id === input.memberId);
  if (!member || member.status !== "active" || member.pauseRequested) return { ok: false, reason: "this member is paused or not on the team" };
  const scoped = engine.store
    .list("grant")
    .filter((g) => g.actionClass === input.actionClass && g.targets.includes(input.target) && g.members.includes(input.memberId));
  if (scoped.length === 0) return { ok: false, reason: `no Team grant from the owner covers ${input.actionClass} for ${input.target}` };
  const asks = new Map(engine.store.list("ask").map((a) => [a.id, a]));
  let reason = "the owner's Team grant for it is used, expired or revoked";
  for (const grant of scoped) {
    if (grant.status !== "active" || grant.usesLeft < 1 || !(time(grant.expiresAt) > now)) continue;
    if (!(time(grant.notBefore) <= now)) {
      reason = "the owner's Team grant for it is still on hold";
      continue;
    }
    const ask = asks.get(grant.askId);
    const option = ask?.options.find((o) => o.id === ask.answer?.option);
    // Only a Confirm-tier answer the owner confirmed in bb makes a grant count:
    // the grant carries that confirm's consent record, for this ask and option.
    if (
      !ask ||
      !WAITING.includes(ask.state) ||
      ask.memberId !== input.memberId ||
      ask.scope?.actionClass !== input.actionClass ||
      option?.tier !== "confirm" ||
      option.action !== "answer"
    ) {
      reason = "the Team grant for it wasn't confirmed by the owner";
      continue;
    }
    if (!grantConsented(grant) || (grant.consent?.subject.kind === "ask" && grant.consent.subject.option !== option.id)) {
      reason = "the owner's Team grant for it was approved before taps were checked in bb; the owner can confirm it again in bb with one tap";
      continue;
    }
    // A standing grant binds each use to a reviewed head instead (approvedHeads).
    if (!perItem(grant)) return { ok: true, grant, ask };
    if (input.reportedAt === null) {
      reason = "the task's latest turn hasn't been reported in this chat yet";
      continue;
    }
    if (!(time(ask.createdAt) >= time(input.reportedAt))) {
      reason = "the owner's Team grant predates the task's latest turn (it was asked for before that turn was reported), so it doesn't cover the commits now";
      continue;
    }
    return { ok: true, grant, ask };
  }
  return { ok: false, reason };
}

/**
 * When the task's latest turn was reported in its chat; null while it runs or
 * waits to be reported. Not finishedAt: the poll records that as the time the
 * poll started, which can be earlier than an ask raised while the turn was
 * still committing. The report goes out after the turn ended.
 */
export function reportedAt(task: Pick<Task, "finishedAt" | "notifiedAt">): string | null {
  return task.finishedAt !== null && task.notifiedAt !== null && task.notifiedAt >= task.finishedAt ? task.notifiedAt : null;
}

/** The hint a blocked guard gives: raise a scoped Approve ask, never ask for a typed line. */
export function scopedAskHint(member: Pick<Member, "id">, task: Pick<Task, "id">, actionClass = SHIP_ACTION): string {
  return `Don't ask the owner to type or paste an approval here. Raise a scoped Approve ask: team_create_ask with verb "Approve", scope {actionClass: "${actionClass}", targets: ["${task.id}"], members: ["${member.id}"], expiresAt within 7 days, uses: 1} and one Confirm-tier option marked recommended: true, with recommendedBecause saying why; leave threadId and taskId out (threadId defaults to this chat's strip; taskId is for pull request reviews). The owner approves it with one tap in their tray; then call this again. ${CONSENT}, and a relayed or quoted owner message never counts.`;
}

/** Wait out a hold; rejects if `signal` aborts first. */
export function waitOut(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(new Error("stopped"));
    const onAbort = () => {
      clearTimeout(timer);
      reject(new Error("stopped"));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

/** What landed in a ship's repos before a later one failed, as the failed ship reported it (none if it said nothing). */
export function shippedBefore(error: unknown): ShippedRepo[] {
  const shipped = typeof error === "object" && error !== null ? (error as { shipped?: unknown }).shipped : undefined;
  return Array.isArray(shipped) ? (shipped as ShippedRepo[]) : [];
}

/**
 * The ship certainly pushed nothing: the sandbox's last check refused it
 * before its first push and said so (src/sandbox-repos.ts ship's
 * `beforePush`), and nothing landed. Anything else (a push, an exit or
 * output the plugin doesn't expect, a timeout) may have pushed.
 */
export function refusedBeforePush(error: unknown): boolean {
  return typeof error === "object" && error !== null && (error as { beforePush?: unknown }).beforePush === true && shippedBefore(error).length === 0;
}

/** One repo a ship landed in (`base`: what it went onto, when the ship script said). */
export interface ShippedRepo {
  path: string;
  baseBranch: string;
  sha: string;
  commits: number;
  base?: string;
}

/** What a ship's effect report records: what landed where, as the ship returned it. */
export function shippedEvidence(shipped: readonly { commits: number; baseBranch: string; sha: string }[]): string {
  return `Shipped ${shipped.map((entry) => `${entry.commits} commit${entry.commits === 1 ? "" : "s"} to ${entry.baseBranch} (${entry.sha.slice(0, 7)})`).join(", ")}`;
}

export type ShipConsent =
  | {
      ok: true;
      approval: string;
      /**
       * Right before the push. A pin ships exactly those commits, never
       * rebased ones (and onto exactly that base, when one is pinned); `live`
       * is the guard's last word, called with nothing awaited before the push.
       */
      beforeShip?: (task: Task) => Promise<void | { pin?: ShipPin[]; live?: () => void }>;
      ran?: (evidence: string, shipped?: readonly ShippedRepo[]) => void;
      /**
       * The ship failed; `shipped`: repos that landed before it stopped
       * (shippedBefore); `beforePush`: it certainly pushed nothing
       * (refusedBeforePush).
       */
      failed?: (reason: string, shipped?: readonly ShippedRepo[], beforePush?: boolean) => void;
      /**
       * The plugin runs the checks before the push (auto-ship, or the owner's
       * OK in the chief's chat), which can take half an hour: boat_ship runs it
       * in the background (src/ship-jobs.ts). `by`: whose ship it is in the
       * audit, as its own failures are logged (plugin: the auto-ship policy).
       */
      runsChecks?: { by: "plugin" | "chief" };
      /** It holds this long before the push so the owner can cancel it (a Team grant's hold), in ms. */
      holdMs?: number;
      /** The owner's approval in the chief's chat it ships under (AutoShip.approvedShip), if any. */
      approvalId?: string;
      /**
       * The owner's own OK it ships under (in the task's chat, or a Team grant),
       * as Your move says it once it ships ("Shipped with your OK"): the
       * guards that log their own ships (auto-ship, the chief's chat) have none.
       */
      ownerOk?: string;
      /**
       * What the ship's record adds once it lands, as its last check read it:
       * an untouched repo whose base moved, which didn't block it (null: nothing).
       */
      shipNote?: () => string | null;
    }
  | { ok: false; reason: string; hint: string | null };

/**
 * The ship guard. In a project that ships automatically, its policy and
 * guards come first (src/auto-ship.ts); when they refuse, only an explicit
 * per-item override counts: the owner's explicit OK to ship in this chat,
 * pinned to the head it saw, or a confirmed Team grant. Elsewhere: the chat
 * check, then (Team on, in the task's orchestrator chat) a confirmed grant.
 * The grant is only checked here; the caller consumes it through beforeShip,
 * immediately before the push, the same way team_grant_use does, and reports
 * the effect through ran. Every grant ship pushes its approved commit.
 * A task of an auto project that its policy doesn't cover (another base
 * branch or repo) also needs the explicit OK, never just any message.
 */
export async function shipConsent(runtime: Runtime, threadId: string | null | undefined, task: Task, signal?: AbortSignal): Promise<ShipConsent> {
  const target = runtime.autoShip && task.delivery === "push" ? runtime.autoShip.target(task, threadId) : null;
  if (target?.kind === "none" && task.boatProject && runtime.projects.get(task.boatProject)?.delivery === "auto") {
    const chat = await explicitChatOk(runtime, threadId, task);
    if (chat.ok) return headBoundChat(runtime, task, signal);
    const chief = chiefApproved(runtime, threadId, task, signal);
    if (chief?.ok) return chief;
    return grantConsent(runtime, threadId, task, signal, withChief(chat.reason, chief));
  }
  if (target && target.kind !== "none") {
    const auto = target.kind === "auto" ? runtime.autoShip!.shipConsent(task, threadId, signal) : null;
    if (auto?.ok) return auto;
    const refusal = auto && !auto.ok ? auto : { reason: target.kind === "refused" ? target.reason : "auto-ship refused it", hint: target.kind === "refused" ? target.hint : null };
    const chat = await explicitChatOk(runtime, threadId, task);
    if (chat.ok) return headBoundChat(runtime, task, signal);
    const chief = chiefApproved(runtime, threadId, task, signal);
    if (chief?.ok) return chief;
    const grant = grantConsent(runtime, threadId, task, signal, `${refusal.reason}, and ${withChief(chat.reason, chief)}`);
    return grant.ok ? grant : { ok: false, reason: grant.reason, hint: refusal.hint ?? grant.hint };
  }
  const chat = await runtime.chatApproval(threadId, task);
  if (chat.ok) return { ok: true, approval: "by the user in chat", ownerOk: "you OK'd it in its chat" };
  const chief = chiefApproved(runtime, threadId, task, signal);
  if (chief?.ok) return chief;
  return grantConsent(runtime, threadId, task, signal, withChief(chat.reason, chief));
}

/**
 * In a project that ships automatically, a ship by hand needs more than any
 * message after the report: the owner's newest message since then must be
 * the message that started this turn (typed by them in bb: not a relay,
 * another chat, an agent, a plugin's message, or one bb says came through
 * its CLI or SDK; notOwnersTurn),
 * and the whole of it an explicit command to ship this task
 * (src/owner-intent.ts): "Ship it" when this task's report is the latest
 * one here, otherwise naming its id ("Ship t_ab12cd34"); a branch it names
 * must be the one the task ships to.
 */
async function explicitChatOk(runtime: Runtime, threadId: string | null | undefined, task: Task): Promise<{ ok: true } | { ok: false; reason: string }> {
  const chat = await runtime.chatApproval(threadId, task);
  if (!chat.ok || !chat.latest) return { ok: false, reason: chat.reason };
  const origin = threadId ? runtime.turnOrigins?.get(threadId) : undefined;
  const notOwners = notOwnersTurn(origin);
  if (notOwners) return { ok: false, reason: `the owner's newest message here isn't an explicit OK to ship: an OK by hand must be their own message that started this turn, and ${notOwners}` };
  const seen = chat.latest.preview.replace(/(…|\.\.\.)$/, "").trim();
  if (seen === "" || !origin!.input.trim().startsWith(seen))
    return { ok: false, reason: "the owner's newest message here isn't an explicit OK to ship: it isn't the message that started this turn, so ask them to say it again (\"Ship it\")" };
  const bases = [task.baseBranch, ...task.extraRepos.map((repo) => repo.baseBranch)].filter((base): base is string => typeof base === "string" && base !== "");
  const said = affirmative(origin!.input, "ship", { id: task.id, bases });
  if (!said.ok) return { ok: false, reason: `the owner's newest message here isn't an explicit OK to ship ${task.id} (${said.reason})` };
  // Unless this task's report is the only one in question, only its id says which: not "it".
  if (chat.sole !== true && !said.namesId)
    return { ok: false, reason: `the owner's newest message here isn't an explicit OK to ship ${task.id}: other work was reported here since, so only the task's id says which; they must name it ("Ship ${task.id}")` };
  return { ok: true };
}

/**
 * The heads right before an approved ship with no base pinned (the owner's OK
 * in the task's chat, a Team grant): fetched (the base GitHub has now), with
 * each tree's state and how far behind its base each head is, for
 * approvedCheck (the same untouched rule as auto-ship's). Null: unreadable.
 */
async function headsToShip(runtime: Runtime, current: Task, signal?: AbortSignal): Promise<HeadRead[] | null> {
  return runtime.service.readHeads(current, signal, { fetch: true, tree: true });
}

/** The owner's explicit OK, pinned to the commits in the sandbox when it was checked: those, and only those, ship. */
async function headBoundChat(runtime: Runtime, task: Task, signal?: AbortSignal): Promise<ShipConsent> {
  const approved = await runtime.service.readHeads(task, signal);
  if (!approved) return { ok: false, reason: "Harbormaster couldn't read the task's commits in its sandbox to bind the owner's OK to them; try again", hint: null };
  let notes: string[] = [];
  return {
    ok: true,
    approval: `by the user in chat (explicit OK, bound to ${approved.map((repo) => shortSha(repo.head)).join(", ")})`,
    ownerOk: "you OK'd it in its chat",
    shipNote: () => shipNote(notes),
    async beforeShip(current) {
      const now = await headsToShip(runtime, current, signal);
      if (!now || !sameHeads(approved, now))
        throw new TaskError(`Not shipped: the task's commits changed since the owner's OK (${now ? headChange(approved, now) : "unreadable"}).`, "approval_stale", "Show the owner the new work and ask them to OK it again.");
      const checked = approvedCheck(current, approved, now);
      if (checked.why) throw new TaskError(`Not shipped: ${checked.why}; nothing was pushed.`, "approval_stale", movedHint(checked.moved!, "show the owner the new work and ask them to OK it again."));
      notes = checked.notes;
      return { pin: pinsFor(approved, checked.untouched, null) };
    },
  };
}

/** A confirmed Team grant for this task, in its lead's home chat (Team on). `refused`: why nothing else counted. */
function grantConsent(runtime: Runtime, threadId: string | null | undefined, task: Task, signal: AbortSignal | undefined, refused: string): ShipConsent {
  const chat = { reason: refused };
  const engine = runtime.team?.engine;
  if (!engine?.enabled() || !threadId || threadId !== task.orchestratorThreadId) return { ok: false, reason: chat.reason, hint: null };
  // The member is the one whose home is this chat (the task's lead), never one
  // that merely has work threaded here.
  const member = engine.store.list("member").find((m) => m.homeThreadId === threadId && m.status !== "archived");
  if (!member) return { ok: false, reason: chat.reason, hint: null };
  const found = findGuardGrant(engine, { memberId: member.id, actionClass: SHIP_ACTION, target: task.id, reportedAt: reportedAt(task) });
  if (!found.ok) return { ok: false, reason: `${chat.reason}, and ${found.reason}`, hint: scopedAskHint(member, task) };
  const { grant, ask } = found;
  let spent = false;
  /** The hold this use waited out (its end, as Team recorded it), until the use is spent or the ship stops. */
  let held: string | null = null;
  /** For the ship's record: each untouched repo whose base moved, as the last read before the push saw it. */
  let notes: string[] = [];
  /** The grant's and the ask's revisions right after the use was spent: a refusal before any push gives exactly that use back. */
  let spentAt: { grant: number; ask: number } | null = null;
  return {
    ok: true,
    approval: `by the owner's Team grant ${grant.id} (ask ${ask.id}, ${grant.consent!.channel === "chief-chat" ? "approved in the chief's chat" : "confirmed in the tray"}: ${grant.consent!.id})`,
    holdMs: engine.holdMs,
    ownerOk: grant.consent!.channel === "chief-chat" ? "you approved its ask in the chief's chat" : "you approved it in your tray",
    shipNote: () => shipNote(notes),
    async beforeShip(current) {
      // Recheck against the task as it is now, then spend one use through team_grant_use's path.
      const recheck = () => {
        const again = findGuardGrant(engine, { memberId: member.id, actionClass: SHIP_ACTION, target: task.id, reportedAt: reportedAt(current) });
        if (!again.ok || again.grant.id !== grant.id)
          throw new TaskError(`Not shipped: ${again.ok ? "the owner's Team grant changed" : again.reason}.`, "approval_required", scopedAskHint(member, task));
        return again.grant;
      };
      // The head this use may ship, and the head the plugin reads in the
      // sandbox now. A mismatch spends nothing.
      const approved = approvedHeads(runtime.service.store, recheck(), task.id);
      if (!approved.ok) throw new TaskError(`Not shipped: ${approved.reason}. The grant's use wasn't spent.`, "approval_required", scopedAskHint(member, task));
      const now = await headsToShip(runtime, current, signal);
      if (!now) throw new TaskError("Not shipped: Harbormaster couldn't read the task's commits in its sandbox. The grant's use wasn't spent; try again.", "ship_check_failed");
      if (!sameHeads(approved.heads, now))
        throw new TaskError(
          `Not shipped: the task's commits aren't the ones ${approved.source} (${headChange(approved.heads, now)}). The grant's use wasn't spent.`,
          "approval_stale",
          perItem(grant) ? scopedAskHint(member, task) : "Request a new review of these commits; once it approves, ship again under the same grant.",
        );
      /** Untouched repos push nothing; one the task touched that's behind its base refuses, naming it. Spends nothing. */
      const behind = (read: readonly HeadRead[]) => {
        const checked = approvedCheck(current, approved.heads, read);
        if (checked.why) throw new TaskError(`Not shipped: ${checked.why}. The grant's use wasn't spent.`, "approval_stale", movedHint(checked.moved!, "get the new head approved."));
        return checked;
      };
      behind(now);
      // The hold: 30 seconds with Cancel in the tray and a push notice, as a
      // held send has, because anyone with bb's CLI reaches the owner's handlers.
      const until = engine.holdEffect(ask.id).after.heldUntil!;
      held = until;
      const commits = now.reduce((sum, repo) => sum + repo.commits, 0);
      const seconds = Math.round(engine.holdMs / 1000);
      void runtime.notify?.({
        title: `Shipping in ${seconds} s: ${task.title}`,
        body: `${commits} commit${commits === 1 ? "" : "s"} to ${task.baseBranch ?? "its base"} under your Team approval. Cancel it in the tray.`,
        threadId: ask.threadId ?? threadId,
      }).catch((error: unknown) => runtime.bb.log.warn(`ship notice: ${error instanceof Error ? error.message : String(error)}`));
      try {
        await waitOut(engine.holdMs, signal);
      } catch {
        engine.releaseHold(ask.id, until);
        throw new TaskError("Not shipped: the ship stopped during its hold. The grant's use wasn't spent.", "cancelled");
      }
      const cancelled = () => new TaskError("Not shipped: the owner cancelled it in the tray. The grant's use wasn't spent.", "cancelled_by_owner");
      if (!engine.holding(ask.id, until)) throw cancelled();
      // A commit made during the hold is refused too.
      const later = await headsToShip(runtime, current, signal);
      if (!later || !sameHeads(approved.heads, later)) {
        engine.releaseHold(ask.id, until);
        throw new TaskError(`Not shipped: the task's commits changed during the hold (${later ? headChange(approved.heads, later) : "unreadable"}). The grant's use wasn't spent.`, "approval_stale");
      }
      let last: ReturnType<typeof behind>;
      try {
        last = behind(later);
      } catch (error) {
        engine.releaseHold(ask.id, until);
        throw error;
      }
      notes = last.notes;
      // The use is spent on exactly these commits: the push sends them, never a
      // rebased or later head (a commit made after this check doesn't ship);
      // an untouched repo pushes nothing.
      return {
        pin: pinsFor(approved.heads, last.untouched, null),
        // The spend is the last word, right before the push with nothing awaited in between (the ship's own
        // final checks, src/ship-jobs.ts, come first in that step). Cancel and this claim can't both win:
        // useGrant clears the hold.
        live: () => {
          spentAt = engine.store.transaction(() => {
            if (!engine.holding(ask.id, until)) throw cancelled();
            // The head this use may ship, again: a review approval that a turn put on hold, or a newer review, spends nothing.
            const last = approvedHeads(runtime.service.store, recheck(), task.id);
            if (!last.ok || !sameHeads(approved.heads, last.heads)) throw new TaskError(`Not shipped: ${last.ok ? "the approved commits changed" : last.reason}. The grant's use wasn't spent.`, "approval_required", scopedAskHint(member, task));
            const used = engine.useGrant(grant.id, member.id, SHIP_ACTION, task.id);
            return { grant: used.revision, ask: engine.store.get("ask", ask.id).revision };
          });
          spent = true;
          held = null;
        },
      };
    },
    failed(reason, _shipped, beforePush) {
      // A failed push keeps its use spent; the ask says why. Nothing to say if
      // the ship stopped before the use (beforeShip or its last word refused),
      // but a hold it waited out ends, so Cancel isn't offered for nothing.
      if (!spent) {
        if (held !== null) {
          try {
            engine.releaseHold(ask.id, held);
          } catch (error) {
            runtime.bb.log.warn(`Team couldn't end the hold on ask ${ask.id}: ${error instanceof Error ? error.message : String(error)}`);
          }
          held = null;
        }
        return;
      }
      // The sandbox's last check refused before any push, and said so: the use
      // comes back, once, if nothing changed the grant or the ask since. Any
      // other failure may have pushed, so its use stays spent.
      if (beforePush === true && spentAt !== null) {
        try {
          if (engine.restoreGrantUse(grant.id, member.id, spentAt, reason)) {
            spent = false;
            spentAt = null;
            return;
          }
        } catch (error) {
          runtime.bb.log.warn(`Team couldn't give back the grant's use on ask ${ask.id}: ${error instanceof Error ? error.message : String(error)}`);
        }
      }
      try {
        engine.effectFailed(ask.id, member.id, reason);
      } catch (error) {
        runtime.bb.log.warn(`Team couldn't record the failed ship on ask ${ask.id}: ${error instanceof Error ? error.message : String(error)}`);
      }
    },
    ran(evidence) {
      try {
        // The receipt says what didn't block it, too.
        const note = shipNote(notes);
        engine.effectRan(ask.id, member.id, note ? `${evidence}. ${note}` : evidence);
      } catch (error) {
        runtime.bb.log.warn(`Team couldn't record the ship on ask ${ask.id}: ${error instanceof Error ? error.message : String(error)}`);
      }
    },
  };
}
