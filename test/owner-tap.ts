// The owner's tap as tests make it: through registerOwnerRpc, the way a UI
// RPC handler gets its OwnerTap from bb; or, for an ask's tap and Clear all,
// through gestureTap with the dispatch hook's record of the tray's composer
// message (src/team/gestures.ts). There's no other way to mint one.
import { gestureTap, registerOwnerRpc, type OwnerTap, type SubmissionContext } from "../src/owner-consent.ts";
import type { TeamEngine } from "../src/team/engine.ts";
import type { AnswerInput, GestureAction } from "../contract-team.ts";

/** An OwnerTap for one call of the named UI method, from the app or another plugin. */
export function ownerTap(via = "answerAsk", caller: "client" | "plugin" = "client"): OwnerTap {
  let handler: ((input: unknown, context: unknown) => OwnerTap) | undefined;
  const bb = { rpc: { register: (_contract: unknown, handlers: Record<string, typeof handler>) => void (handler = handlers[via]) } };
  registerOwnerRpc(bb as never, { [via]: {} } as never, { [via]: (_input: unknown, owner: OwnerTap) => owner } as never);
  return handler!(null, { experimental_caller: caller === "plugin" ? { kind: "plugin", pluginId: "other" } : { kind: "client" } });
}

/**
 * The tray's message, as bb's dispatch hook describes it: the owner sent
 * `text` in `threadId` from bb's app through the composer's submit, which
 * paired `{ boatGesture: requestId }` with this plugin's id ("boat").
 * `overrides`: what a forged or other message differs in.
 */
export function trayMessage(threadId: string, text: string, requestId: string, overrides: Partial<SubmissionContext> = {}): SubmissionContext {
  return {
    thread: { id: threadId },
    attempt: "start-turn",
    initiator: "user",
    senderThreadId: null,
    origin: "app",
    originPluginId: null,
    input: { text },
    queuedMessages: [],
    experimental_submission: { pluginId: "boat", data: { boatGesture: requestId } },
    ...overrides,
  };
}

/** The owner's tap that a tray message proved (gestureTap), for the UI method `via`. */
export function gestureOwnerTap(via = "confirmAsk"): OwnerTap {
  const expected = { pluginId: "boat", threadId: "home-chief", requestId: `g_${"0".repeat(32)}`, text: "[team · tap] test [/team]" };
  const tap = gestureTap(trayMessage(expected.threadId, expected.text, expected.requestId), expected, via);
  if (typeof tap === "string") throw new Error(tap);
  return tap;
}

/**
 * The owner's tap through the tray, end to end: open the one-time request
 * (openOwnerGesture), send its words as the tray does (the team runtime's
 * dispatch hook), and return its id for the action's call.
 */
/** Where the tray's message goes: the team runtime (its dispatch), or the plugin's whole message.dispatch hook. */
export type DispatchTarget = { dispatch(context: never): { action: string } | Promise<{ action: string }> };

export async function trayGesture(
  rpc: <T>(method: string, input: unknown) => Promise<T>,
  team: DispatchTarget,
  action: GestureAction,
): Promise<string> {
  const opened = await rpc<{ requestId: string; text: string; threadId: string }>("openOwnerGesture", action);
  const decision = await team.dispatch(trayMessage(opened.threadId, opened.text, opened.requestId) as never);
  if (decision.action !== "proceed") throw new Error(`the tray's message was refused: ${JSON.stringify(decision)}`);
  return opened.requestId;
}

/** The tap a call needs proven, as the tray proves it; null: none (an answer that waits for its confirm, say). */
function gestureFor(method: string, input: Record<string, unknown>): GestureAction | null {
  if (method === "confirmAsk") return { kind: "confirmAsk", askId: String(input.askId), revision: Number(input.revision) };
  if (method === "confirmClearAll") return { kind: "clearAll", items: input.items as { askId: string; revision: number }[] };
  if (method === "answerAsk") return { kind: "answerAsk", askId: String(input.askId), revision: Number(input.revision), option: String(input.option) };
  return null;
}

/**
 * An RPC caller that taps as the owner does in the tray: before answerAsk,
 * confirmAsk or confirmClearAll it opens the one-time request and sends the
 * tray's message through the dispatch hook, then calls with its id. One the
 * tray wouldn't prove (an answer that waits for its confirm, a stale ask)
 * goes as a plain call, as the tray sends it.
 */
export function trayRpc<R extends (method: string, input: unknown, ...rest: never[]) => Promise<unknown>>(rpc: R, team: DispatchTarget): R {
  return (async (method: string, input: unknown, ...rest: never[]) => {
    const action = input && typeof input === "object" && !("gesture" in input) ? gestureFor(method, input as Record<string, unknown>) : null;
    if (action) {
      const opened = (await rpc("openOwnerGesture", action).catch(() => null)) as { requestId: string; text: string; threadId: string } | null;
      if (opened) {
        const decision = await team.dispatch(trayMessage(opened.threadId, opened.text, opened.requestId) as never);
        if (decision.action !== "proceed") throw new Error(`the tray's message was refused: ${JSON.stringify(decision)}`);
        return rpc(method, { ...(input as object), gesture: opened.requestId }, ...rest);
      }
    }
    return rpc(method, input, ...rest);
  }) as R;
}

/** The owner's tap on an ask's option, as answerAsk records it (proven by the tray's message when it takes effect at once). */
export function tapAnswer(engine: TeamEngine, input: Omit<AnswerInput, "text" | "surface"> & Partial<Pick<AnswerInput, "text" | "surface">>) {
  const full: AnswerInput = { text: "", surface: "tray", ...input };
  return engine.answer(full, gestureOwnerTap("answerAsk").consent({ kind: "ask", askId: full.askId, revision: full.revision, option: full.option }));
}

/** The owner's confirm tap, as confirmAsk records it: bound to the revision and the restated option, proven by the tray's message. */
export function tapConfirm(engine: TeamEngine, askId: string, revision: number, token: string) {
  const option = engine.store.get("ask", askId).answer?.option ?? "";
  return engine.confirm(askId, revision, token, gestureOwnerTap("confirmAsk").consent({ kind: "ask", askId, revision, option }));
}

/** The approve callback the Ship and Merge UI handlers pass to their interactions. */
export const approveRequest = (action: "ship" | "merge") => (taskId: string, requestId: string) =>
  ownerTap(action === "ship" ? "requestShip" : "requestMerge").consent({ kind: "task", taskId, action, requestId });
