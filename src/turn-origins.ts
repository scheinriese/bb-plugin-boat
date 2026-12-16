// Who started each chat's current turn, from bb's dispatch hook
// (MessageDispatchHookContext): the initiator, the sending thread, how it was
// sent (bb's app, its CLI, a plugin or the SDK), the input, and when that
// input was written. The one sender signal this SDK has; tools that act on
// the owner's own words in a chat (boat_delivery_policy, an explicit OK to
// ship in an auto project) read it. Cleared when the chat goes idle.

/** How bb says a dispatch was requested: its app, its CLI, a plugin, the SDK; "mixed" for a group that differs; null for core-driven sends. */
export type TurnVia = "app" | "cli" | "plugin" | "sdk" | "mixed" | null;

export interface TurnOrigin {
  initiator: string;
  senderThreadId: string | null;
  /** bb's dispatch origin (TurnVia). */
  via: TurnVia;
  input: string;
  /**
   * When the input was written (ms): a queued message's own createdAt (for a
   * group, the earliest), or the dispatch time for an inline send. Not when it
   * was dispatched: a message queued before a Pause and drained after it is
   * still older than the Pause.
   */
  at: number;
  /**
   * Another message joined this turn after it started (a steer, from anyone):
   * the chat's latest message is then no longer the one that started it.
   * team_owner_approve refuses such a turn (docs/team/SPEC.md §5.13).
   */
  joined?: boolean;
}

interface DispatchContext {
  attempt: string;
  thread: { id: string };
  initiator: string;
  senderThreadId: string | null;
  origin?: string | null;
  input: { text: string };
  queuedMessages?: readonly { createdAt: number }[];
}

/** bb's createdAt in ms (seconds if it looks like seconds). */
const ms = (value: number) => (value < 1e12 ? value * 1000 : value);

export class TurnOrigins {
  private readonly origins = new Map<string, TurnOrigin>();

  /** The dispatch hook: a start-turn attempt records its origin; a message joining that turn marks it. */
  record(context: DispatchContext, now = Date.now()): void {
    if (context.attempt !== "start-turn") {
      const current = this.origins.get(context.thread.id);
      if (current) this.origins.set(context.thread.id, { ...current, joined: true });
      return;
    }
    const queued = (context.queuedMessages ?? []).map((row) => row.createdAt).filter((at) => typeof at === "number" && Number.isFinite(at));
    const via = context.origin === undefined || context.origin === null ? null : (["app", "cli", "plugin", "sdk", "mixed"].includes(context.origin) ? (context.origin as TurnVia) : "mixed");
    this.origins.set(context.thread.id, {
      initiator: context.initiator,
      senderThreadId: context.senderThreadId,
      via,
      input: context.input.text,
      at: queued.length > 0 ? Math.min(...queued.map(ms)) : now,
    });
  }

  get(threadId: string): TurnOrigin | undefined {
    return this.origins.get(threadId);
  }

  clear(threadId: string): void {
    this.origins.delete(threadId);
  }
}

/**
 * Why this turn isn't plainly the owner's own, typed in bb's app; null if it
 * is. A relay, another chat, an agent, a tool result, a mixed group, or a
 * message bb says came through its CLI, the SDK or a plugin never counts. A
 * null origin (no origin on record) is allowed: bb gives none for some of its
 * own sends, so this depends on bb's provenance (SECURITY.md).
 */
export function notOwnersTurn(origin: TurnOrigin | undefined): string | null {
  if (!origin || origin.initiator !== "user" || origin.senderThreadId !== null) return "this turn wasn't started by them (a relayed message, another chat's message, an agent or a tool result never counts)";
  if (origin.via !== null && origin.via !== "app") return `bb says this turn's message came ${origin.via === "mixed" ? "from a mix of sources" : `through ${origin.via === "cli" ? "its CLI" : origin.via === "sdk" ? "its SDK" : "a plugin"}`}, not typed in bb by them`;
  return null;
}
