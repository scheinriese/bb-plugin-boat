// Stale approvals: scoped asks that wait on the owner although no answer could
// make a grant anyone can use. They close as "retired" (engine.retire), with
// a plain reason on their card, and leave Your move, the tray and the strip
// for Today's Recently retired. This only ever closes asks and revokes their grants; it never maps a
// target onto anything, extends a scope or makes a grant (src/team/consent.ts
// keeps its rules exactly as they are).
import type { Ask, Grant, Member } from "../../contract-team.ts";
import { needsReconfirm } from "../../contract-consent.ts";
import type { Runtime } from "../runtime.ts";
import type { BoatService } from "../service.ts";
import type { Task } from "../store.ts";
import type { TeamEngine } from "./engine.ts";
import { SHIP_ACTION } from "./consent.ts";

/** A ship ask whose targets aren't Harbormaster tasks: an older repo-wide one ("acme/web:main"). */
export const RETIRED_REPO_WIDE =
  "This older repo-wide permission no longer applies. Reviewed work now ships per task, or automatically once you turn on auto-ship in the project's orchestrator chat.";
/** A scope whose expiry has passed: no answer can make a grant from it. */
export const RETIRED_EXPIRED =
  "This permission expired, so it no longer applies. The team asks again if it's still needed.";
/** Every member the scope names is no longer on the team (a lead replaced by a newer chat, say). */
export const RETIRED_MEMBER =
  "The member that asked for this is no longer on the team, so this permission no longer applies.";
/** Every member the scope names is paused (by you, or by Pause and revoke). */
export const RETIRED_PAUSED =
  "The member that asked for this is paused, so this permission no longer applies. Once you resume them, they ask again if it's still needed.";
/** Every task a ship scope names already has its work on the base branch (shipped, or its pull request merged). */
export const RETIRED_SHIPPED =
  "This work already shipped: its commits are on the base branch, so this permission no longer applies. New work gets a new ask.";
/** Every task a ship scope names was closed, and not all of them shipped. */
export const RETIRED_CLOSED = "This task was closed, so this permission no longer applies.";
/** A pull request's Review ask whose task merged it already. */
export const RETIRED_MERGED = "This pull request already merged, so there's nothing left to review.";

const WAITING = ["open", "confirming", "verifying"];

/**
 * Where a task's work stands for a ship or merge ask: "shipped" when its work
 * is already on the base branch, "closed" when it was closed without that,
 * null while it may still ship (or Harbormaster doesn't know).
 */
export type Delivery = "shipped" | "closed" | null;

/**
 * Where a task's work stands, from what Harbormaster recorded (never a
 * guess): shipped since its last turn, or nothing left off the base when that
 * turn ended (its head is already there); for a pull request, merged. A task
 * that's running or starting may still make commits, so it's null.
 */
export function deliveryOf(service: Pick<BoatService, "store" | "shippedSinceLastTurn">, task: Task | null): Delivery {
  if (!task || task.role === "review" || task.status === "running" || task.status === "starting") return null;
  const closed = task.status === "done" || task.status === "cancelled";
  if (task.delivery === "pr") {
    const merged = service.store.latestEvent(task.id, "merged");
    if (merged && (closed || (task.finishedAt !== null && merged.at >= task.finishedAt))) return "shipped";
    return closed ? "closed" : null;
  }
  if (service.shippedSinceLastTurn(task)) return "shipped";
  // Checked when its last turn ended: nothing to ship (a ship sets it too).
  if (task.turns > 0 && task.unshipped === 0 && (task.status === "idle" || closed)) return "shipped";
  return closed ? "closed" : null;
}

export interface StaleAskFacts {
  /** Harbormaster has this task. */
  task: (id: string) => boolean;
  /** Where a task's work stands for a ship (deliveryOf); absent: not checked. */
  delivered?: (id: string) => Delivery;
  member: (id: string) => Pick<Member, "status" | "pauseRequested"> | undefined;
  grants: readonly Pick<Grant, "askId" | "status" | "consent">[];
  now: number;
}

/**
 * Why a scoped ask that waits on the owner can't make a usable grant, or
 * null if it can. It waits while it's open, confirming or verifying, or
 * answered with an older grant to confirm again (the tray shows those). A
 * ship or merge in its hold is left to finish or refuse on its own.
 *
 * - A `ship` scope with a target that isn't a Harbormaster task: an older
 *   repo-wide ask. The ship guard only matches a task id (findGuardGrant).
 * - A `ship` scope whose tasks all have their work on the base branch
 *   already (shipped since their last turn, nothing left off the base, or
 *   merged), or were closed: nothing is left for a grant to ship.
 * - A scope whose expiry has passed: applying an answer refuses it.
 * - A scope whose members are all inactive: paused, archived or gone, as the
 *   ship guard reads them (status not active, or a pause requested).
 */
export function staleAskReason(ask: Ask, facts: StaleAskFacts): string | null {
  const scope = ask.scope;
  if (!scope || ask.after.heldUntil) return null;
  if (!WAITING.includes(ask.state) && !needsReconfirm(ask, facts.grants)) return null;
  // A ship ask goes by its targets, whether or not it also names one in taskId.
  if (scope.actionClass === SHIP_ACTION && scope.targets.some((target) => !facts.task(target))) return RETIRED_REPO_WIDE;
  // Every task it names already has its work on the base (or was closed): no answer leaves anything to ship.
  if (scope.actionClass === SHIP_ACTION && facts.delivered) {
    const states = scope.targets.map((target) => facts.delivered!(target));
    if (states.every((state) => state !== null)) return states.every((state) => state === "shipped") ? RETIRED_SHIPPED : RETIRED_CLOSED;
  }
  // Times compare parsed: a scope's expiry keeps the format the asking agent wrote.
  if (!(Date.parse(scope.expiresAt) > facts.now)) return RETIRED_EXPIRED;
  const members = scope.members.map((id) => facts.member(id));
  if (members.every((m) => !m || m.status !== "active" || m.pauseRequested))
    return members.some((m) => m && m.status !== "archived") ? RETIRED_PAUSED : RETIRED_MEMBER;
  return null;
}

/**
 * Retire each ask staleAskReason names: Team runs it each time it prepares,
 * after the lead sync (an ask that can move to its project's new lead moves
 * first), and before a ship confirm reads its facts. Returns the retired asks.
 */
export function retireStaleAsks(runtime: Pick<Runtime, "service">, engine: TeamEngine, asks: readonly Ask[] = engine.store.waitingScopedAsks()): Ask[] {
  if (!asks.some((ask) => ask.scope)) return [];
  // Only what these asks name: their members by id, and grants only for an answered one.
  const members = new Map<string, Member | undefined>();
  let grants: Grant[] | null = null;
  const facts: StaleAskFacts = {
    task: (id) => runtime.service.store.get(id) !== null,
    delivered: (id) => deliveryOf(runtime.service, runtime.service.store.get(id)),
    member: (id) => {
      if (!members.has(id))
        try {
          members.set(id, engine.store.get("member", id));
        } catch {
          members.set(id, undefined);
        }
      return members.get(id);
    },
    get grants() {
      return (grants ??= engine.store.list("grant"));
    },
    now: engine.now().getTime(),
  };
  const retired: Ask[] = [];
  for (const ask of asks) {
    const reason = staleAskReason(ask, facts);
    if (reason) retired.push(engine.retire(ask.id, ask.revision, reason));
  }
  return retired;
}
