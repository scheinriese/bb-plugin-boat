// The one final gate for consent from the owner's words in the chief's chat
// (docs/team/SPEC.md §5.13). Every write of that consent (an approval
// recorded, an ask answered, auto-ship turned on) and every act under it (the
// push or merge, in the step that spends the approval) calls
// assertConsentStillValid synchronously, with nothing awaited between the
// gate and the write or act, so nothing can change in between. It reads
// everything again as it is then, against what was verified at the start:
//
// - Team is on, and nothing stopped Team's flow since the owner wrote (Team
//   turned off, a member paused or gone, the chief's home moved: each
//   retires every unused approval, and earlier words approve nothing);
// - the chat the words were said in is still the chief's current home;
// - while the chief acts within the owner's turn: that turn is still the
//   exact dispatch record verified at the start (bb's TurnOrigins entry, the
//   same object: a new message, an edit or a steer replaces it), nothing has
//   joined it, and its text hashes the same;
// - the chief, and the member acting on the words (the chief itself, or the
//   task's lead), aren't paused (Pause and revoke included);
// - for an approval being spent: it's still unused and unexpired.
//
// A check anywhere else is an early refusal; this gate is the last word.
import { createHash } from "node:crypto";
import type { Runtime } from "../runtime.ts";
import { TaskError } from "../service.ts";
import type { TurnOrigin } from "../turn-origins.ts";
import type { TeamEngine } from "./engine.ts";
import type { OwnerApproval } from "../../contract-team.ts";

/** What consent from the owner's words was verified against, captured at the start. */
export interface ConsentContext {
  /** The chat the owner said it in: the chief's home then. */
  readonly threadId: string;
  /** bb's id for the owner's message. */
  readonly messageId: string;
  /** sha256 of the turn's text as verified. */
  readonly textHash: string;
  /** When the owner wrote it (ms). */
  readonly writtenAt: number;
  /**
   * The chief's turn the message started, as bb's dispatch record had it when
   * verified (compared by identity); null for a lead acting later on a stored
   * approval, whose turn is long over.
   */
  readonly turn: TurnOrigin | null;
  /** Who acts on it: the chief, or the task's lead (member id). */
  readonly actorId: string;
}

export const textHash = (text: string) => createHash("sha256").update(text).digest("hex");

/** The context for the chief acting within the owner's verified turn. */
export function chiefContext(input: { threadId: string; messageId: string; turn: TurnOrigin; chiefId: string }): ConsentContext {
  return Object.freeze({ threadId: input.threadId, messageId: input.messageId, textHash: textHash(input.turn.input), writtenAt: input.turn.at, turn: input.turn, actorId: input.chiefId });
}

/** The context for a lead acting later on a stored approval: the chat and message it records, and the lead. */
export function leadContext(approval: OwnerApproval, leadId: string): ConsentContext {
  const words = approval.consent.words;
  return Object.freeze({ threadId: words?.threadId ?? "", messageId: words?.messageId ?? "", textHash: "", writtenAt: Date.parse(words?.writtenAt ?? "") || 0, turn: null, actorId: leadId });
}

/**
 * Why the owner's words themselves no longer count, for good, or null: the
 * chat they said them in is no longer the chief's home, Team's flow stopped
 * after they wrote (Team turned off, a member paused or gone), or (while the
 * chief acts in their turn) that turn was edited, added to or replaced.
 */
export function wordsProblem(runtime: Pick<Runtime, "turnOrigins">, engine: TeamEngine, ctx: ConsentContext): string | null {
  const chief = engine.chief();
  if (!chief || !ctx.threadId || chief.homeThreadId !== ctx.threadId) return "the chief's home chat changed since the owner wrote there, so their words in it no longer count";
  const stopped = engine.store.stoppedSince(ctx.writtenAt);
  if (stopped) return `${stopped} after the owner wrote that, so their words no longer count; ask them again`;
  if (ctx.turn) {
    const now = runtime.turnOrigins?.get(ctx.threadId);
    if (now !== ctx.turn || now.joined || textHash(now.input) !== ctx.textHash)
      return "the owner's turn changed since their words were read (edited, added to or replaced), so they no longer count; ask them again";
  }
  return null;
}

/** Why consent under `ctx` doesn't hold now (and, with `approvalId`, why that approval can't be spent), or null. Synchronous. */
export function consentProblem(runtime: Pick<Runtime, "turnOrigins">, engine: TeamEngine, ctx: ConsentContext, approvalId?: string): string | null {
  if (!engine.enabled()) return "Team is off";
  const gone = wordsProblem(runtime, engine, ctx);
  if (gone) return gone;
  return approvalId ? engine.approvalProblem(approvalId, ctx.actorId) : engine.actorProblem(ctx.actorId);
}

/**
 * The final gate: throws unless consent under `ctx` still holds. Call it
 * with nothing awaited between it and the consent write or act it guards.
 * `not`: what didn't happen, for the refusal ("Not approved", "Not shipped").
 */
export function assertConsentStillValid(runtime: Pick<Runtime, "turnOrigins">, engine: TeamEngine, ctx: ConsentContext, approvalId?: string, not = "Not approved"): void {
  const problem = consentProblem(runtime, engine, ctx, approvalId);
  if (problem) throw new TaskError(`${not}: ${problem}.`, "approval_stale", "Nothing was approved, shipped or merged under the owner's words; ask them again if it's still wanted.");
}
