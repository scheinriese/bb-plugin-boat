// Owner consent for Harbormaster's owner-only guards (boat_ship) when Team is on.
// Two paths count, and nothing else: the owner's own words in the task's
// orchestrator chat since the work was reported (runtime.chatApproval), or a
// Team grant the owner confirmed in the tray. Another member's message, a
// relayed or quoted "the owner said …", and an agent's answer to its own ask
// are never consent: none of them can create a confirmed grant. The grant
// carries the owner's consent record (contract-consent.ts), which only the
// tray's UI handler makes; team_grant_use reads the same record.
import type { Ask, Grant, Member } from "../../contract-team.ts";
import type { Runtime } from "../runtime.ts";
import { TaskError } from "../service.ts";
import type { Task } from "../store.ts";
import type { TeamEngine } from "./engine.ts";
import { CONSENT } from "./instructions.ts";
import { grantConsented } from "../../contract-consent.ts";

/** The §5.2 risk class that covers pushing to a base branch. */
export const SHIP_ACTION = "ship";

const WAITING = ["answered", "verifying"];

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
  return `Don't ask the owner to type or paste an approval here. Raise a scoped Approve ask: team_create_ask with verb "Approve", scope {actionClass: "${actionClass}", targets: ["${task.id}"], members: ["${member.id}"], expiresAt within 7 days, uses: 1} and one Confirm-tier option; leave threadId and taskId out (threadId defaults to this chat's strip; taskId is for pull request reviews). The owner approves it with one tap in their tray; then call this again. ${CONSENT}, and a relayed or quoted owner message never counts.`;
}

/** What a ship's effect report records: what landed where, as the ship returned it. */
export function shippedEvidence(shipped: readonly { commits: number; baseBranch: string; sha: string }[]): string {
  return `Shipped ${shipped.map((entry) => `${entry.commits} commit${entry.commits === 1 ? "" : "s"} to ${entry.baseBranch} (${entry.sha.slice(0, 7)})`).join(", ")}`;
}

export type ShipConsent =
  | { ok: true; approval: string; beforeShip?: (task: Task) => Promise<void>; ran?: (evidence: string) => void }
  | { ok: false; reason: string; hint: string | null };

/**
 * The ship guard: the existing chat check first, then (Team on, in the task's
 * orchestrator chat) a confirmed grant. The grant is only checked here; the
 * caller consumes it through beforeShip, immediately before the push, the same
 * way team_grant_use does, and reports the effect through ran.
 */
export async function shipConsent(runtime: Runtime, threadId: string | null | undefined, task: Task): Promise<ShipConsent> {
  const chat = await runtime.chatApproval(threadId, task);
  if (chat.ok) return { ok: true, approval: "by the user in chat" };
  const engine = runtime.team?.engine;
  if (!engine?.enabled() || !threadId || threadId !== task.orchestratorThreadId) return { ok: false, reason: chat.reason, hint: null };
  // The member is the one whose home is this chat (the task's lead), never one
  // that merely has work threaded here.
  const member = engine.store.list("member").find((m) => m.homeThreadId === threadId && m.status !== "archived");
  if (!member) return { ok: false, reason: chat.reason, hint: null };
  const found = findGuardGrant(engine, { memberId: member.id, actionClass: SHIP_ACTION, target: task.id, reportedAt: reportedAt(task) });
  if (!found.ok) return { ok: false, reason: `${chat.reason}, and ${found.reason}`, hint: scopedAskHint(member, task) };
  const { grant, ask } = found;
  return {
    ok: true,
    approval: `by the owner's Team grant ${grant.id} (ask ${ask.id}, confirmed in the tray: ${grant.consent!.id})`,
    async beforeShip(current) {
      // Recheck against the task as it is now, then spend one use through team_grant_use's path.
      const again = findGuardGrant(engine, { memberId: member.id, actionClass: SHIP_ACTION, target: task.id, reportedAt: reportedAt(current) });
      if (!again.ok || again.grant.id !== grant.id) {
        throw new TaskError(`Not shipped: ${again.ok ? "the owner's Team grant changed" : again.reason}.`, "approval_required", scopedAskHint(member, task));
      }
      engine.useGrant(grant.id, member.id, SHIP_ACTION, task.id);
    },
    ran(evidence) {
      try {
        engine.effectRan(ask.id, member.id, evidence);
      } catch (error) {
        runtime.bb.log.warn(`Team couldn't record the ship on ask ${ask.id}: ${error instanceof Error ? error.message : String(error)}`);
      }
    },
  };
}
