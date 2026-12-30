// Who started each chat's current turn, from bb's dispatch hook
// (MessageDispatchHookContext): the initiator, the sending thread, how it was
// sent (bb's app, its CLI, a plugin or the SDK), which plugin sent it, the
// input, and when that input was written. The one sender signal this SDK has;
// tools that act on the owner's own words in a chat (boat_delivery_policy, an
// explicit OK to ship in an auto project, team_owner_approve) read it.
// Cleared when the chat goes idle.
//
// Provenance decides, never the text. bb names the plugin on every message a
// plugin sends through bb's SDK (originPluginId, set by bb over whatever the
// plugin claims): Harbormaster's notices and Team's relays carry "boat". The
// owner's own messages, from bb's app on this machine, its web app or their
// phone, carry none. So a message with a plugin's id is never the owner's,
// whatever plugin it is, and one without can be.

/** How bb says a dispatch was requested: its app, its CLI, a plugin, the SDK; "mixed" for a group that differs; null for core-driven sends. */
export type TurnVia = "app" | "cli" | "plugin" | "sdk" | "mixed" | null;

export interface TurnOrigin {
  initiator: string;
  senderThreadId: string | null;
  /** bb's dispatch origin (TurnVia). */
  via: TurnVia;
  /**
   * The plugin bb says sent this turn's message (originPluginId): its id,
   * "mixed" for a group whose messages differ, null when no plugin did.
   */
  pluginId: string | null;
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

/** Who sent a message, as bb's dispatch hook records it: the dispatch, or one queued row of it. */
export interface MessageProvenance {
  initiator?: string | null;
  senderThreadId?: string | null;
  origin?: string | null;
  originPluginId?: string | null;
}

interface DispatchContext extends MessageProvenance {
  attempt: string;
  /** The chat, with its status when bb asked (BUSY: bb holds a turn-starting message until the running turn ends). */
  thread: { id: string; status?: string | null };
  initiator: string;
  senderThreadId: string | null;
  input: { text: string };
  queuedMessages?: readonly (MessageProvenance & { createdAt: number })[];
  /** A plugin's composer submit (src/team/gestures.ts): words a plugin wrote, never the owner's own. */
  experimental_submission?: { pluginId: string } | null;
}

/** A plugin's id as bb records it (originPluginId), or null when it names none. */
const pluginOf = (value: string | null | undefined): string | null => (typeof value === "string" && value !== "" ? value : null);

/**
 * bb marks this message (a dispatch, or one queued row of it) as the
 * owner's: user-written, from no other chat, and sent by no plugin (no
 * originPluginId). Provenance only, never the text.
 */
const ownerAuthored = (row: MessageProvenance): boolean =>
  row.initiator === "user" && (row.senderThreadId ?? null) === null && pluginOf(row.originPluginId) === null;

/**
 * Does this dispatch carry a new message of the owner's: a turn they start, a
 * message they add to a running one or one bb queues behind it, through any
 * client (voiding is the stricter side)? Provenance decides, never the text:
 * a message bb marks as theirs counts whatever it says (a pasted "[boat]"
 * notice, a quoted relay, nothing at all), and a plugin's, an agent's or
 * another chat's never does. In a queued group, any one of theirs counts.
 */
export function ownerWroteIn(context: MessageProvenance & { queuedMessages?: readonly MessageProvenance[] }): boolean {
  const rows = context.queuedMessages ?? [];
  return rows.length > 0 ? rows.some(ownerAuthored) : ownerAuthored(context);
}

/**
 * Chat states in which bb holds a turn-starting message until the running
 * turn ends: a turn is running ("active"), being stopped ("stopping") or
 * still starting ("starting"). bb's own waits come after the dispatch hooks,
 * so the hook sees such a message as "start-turn", but it starts no turn
 * then: it waits in the chat's queue (a Harbormaster notice sent while the
 * chief works on the owner's words, say) and starts its own turn later,
 * through the hook again.
 */
const BUSY = new Set(["active", "starting", "stopping"]);

/** bb's createdAt in ms (seconds if it looks like seconds). */
const ms = (value: number) => (value < 1e12 ? value * 1000 : value);

export class TurnOrigins {
  private readonly origins = new Map<string, TurnOrigin>();

  /**
   * The dispatch hook: a start-turn attempt records its origin; a message
   * joining that turn marks it. A turn-starting message bb holds until the
   * running turn ends (BUSY) is recorded only if it's the owner's: their
   * fresh words replace the running turn's record, as before, so the words
   * that started it stop counting. Anyone else's (a plugin's notice, an
   * agent's or another chat's message) leaves the record as it is: it isn't
   * in the chat yet, and it's recorded when it starts a turn of its own.
   */
  record(context: DispatchContext, now = Date.now()): void {
    const threadId = context.thread.id;
    if (context.attempt !== "start-turn") {
      const current = this.origins.get(threadId);
      if (current) this.origins.set(threadId, { ...current, joined: true });
      return;
    }
    if (BUSY.has(context.thread.status ?? "") && !ownerWroteIn(context)) return;
    const rows = context.queuedMessages ?? [];
    const queued = rows.map((row) => row.createdAt).filter((at) => typeof at === "number" && Number.isFinite(at));
    const via = context.origin === undefined || context.origin === null ? null : (["app", "cli", "plugin", "sdk", "mixed"].includes(context.origin) ? (context.origin as TurnVia) : "mixed");
    // bb's own summary of the group's plugin ids; a row naming one that the summary doesn't is a mix.
    // A message a plugin's composer submit sent (the tray's tap) carries that plugin's words: it counts as the plugin's.
    const pluginId = pluginOf(context.originPluginId) ?? pluginOf(context.experimental_submission?.pluginId) ?? (rows.some((row) => pluginOf(row.originPluginId) !== null) ? "mixed" : null);
    this.origins.set(threadId, {
      initiator: context.initiator,
      senderThreadId: context.senderThreadId,
      via,
      pluginId,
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
 * Why this turn isn't plainly the owner's own; null if it is. bb's record
 * decides: they started it (initiator user, from no other chat), and no
 * plugin sent its message (no originPluginId), whatever plugin, Harbormaster
 * included. So a message they type in bb's app, its web app or on their
 * phone counts, with no origin on record or even "plugin" with no plugin
 * named (bb names the plugin on every message a plugin sends). A relay,
 * another chat, an agent, a tool result, a mixed group, or a message bb says
 * came through its CLI or the SDK never counts. That depends on bb's
 * provenance (SECURITY.md).
 */
export function notOwnersTurn(origin: TurnOrigin | undefined): string | null {
  if (!origin || origin.initiator !== "user" || origin.senderThreadId !== null) return "this turn wasn't started by them (a relayed message, another chat's message, an agent or a tool result never counts)";
  if (origin.pluginId !== null) return `bb says this turn's message came ${origin.pluginId === "mixed" ? "from a mix of sources" : `through a plugin (${origin.pluginId})`}, not typed in bb by them`;
  if (origin.via === "cli" || origin.via === "sdk" || origin.via === "mixed") return `bb says this turn's message came ${origin.via === "mixed" ? "from a mix of sources" : `through ${origin.via === "cli" ? "its CLI" : "its SDK"}`}, not typed in bb by them`;
  return null;
}
