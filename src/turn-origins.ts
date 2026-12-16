// Who started each chat's current turn, from bb's dispatch hook
// (MessageDispatchHookContext): the initiator, the sending thread and the
// input. The one sender signal this SDK has; tools that act on the owner's
// own words in a chat (boat_delivery_policy) read it. Cleared when the chat
// goes idle.
export interface TurnOrigin {
  initiator: string;
  senderThreadId: string | null;
  input: string;
  /** When the turn started (ms): an enabling message older than a Pause or Turn off doesn't count. */
  at: number;
}

export class TurnOrigins {
  private readonly origins = new Map<string, TurnOrigin>();

  /** The dispatch hook: a start-turn attempt records its origin. */
  record(context: { attempt: string; thread: { id: string }; initiator: string; senderThreadId: string | null; input: { text: string } }): void {
    if (context.attempt !== "start-turn") return;
    this.origins.set(context.thread.id, { initiator: context.initiator, senderThreadId: context.senderThreadId, input: context.input.text, at: Date.now() });
  }

  get(threadId: string): TurnOrigin | undefined {
    return this.origins.get(threadId);
  }

  clear(threadId: string): void {
    this.origins.delete(threadId);
  }
}
