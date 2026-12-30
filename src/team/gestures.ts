// The owner's taps that carry consent, proven by bb's composer (see the top
// of src/owner-consent.ts). An ask's answer that takes effect at once, its
// confirm, and Clear all, go in three steps:
// 1. open: the tray asks for a one-time request for exactly that action (an
//    ask at one revision and option, or Clear all's cards). It gets an id
//    and the words its message says; nothing is decided yet.
// 2. the tray sends those words in the chief's home chat through its
//    composer (submit, with the id as its data). bb's dispatch hook (prove)
//    checks it's the owner's message from bb's app, with this plugin's
//    submission, the request's id and words, in the chat the request was
//    opened for, and makes the request's OwnerTap. Anything else with this
//    plugin's submission is refused, and the message isn't sent.
// 3. the tray calls the action's handler with the id (take): it gets that
//    tap, once, for exactly the action it was opened for.
// An RPC call with no proven request makes no consent, whatever its caller
// (bb's app, its CLI, an agent's shell): no request is proven without the
// composer's message.
import { randomBytes } from "node:crypto";
import type { GestureAction } from "../../contract-team.ts";
import { gestureTap, NEEDS_GESTURE, submittedGesture, type OwnerTap, type SubmissionContext } from "../owner-consent.ts";

/** How long a request waits for its message, and then for its handler (ms). */
export const GESTURE_TTL_MS = 60_000;
/** Requests open at once (the oldest goes first). */
const LIMIT = 200;

interface Request {
  id: string;
  action: GestureAction;
  threadId: string;
  text: string;
  expiresAt: number;
  tap: OwnerTap | null;
}

/** The UI method each action's consent names (its `via`). */
const METHOD: Record<GestureAction["kind"], string> = { answerAsk: "answerAsk", confirmAsk: "confirmAsk", clearAll: "confirmClearAll" };

export const GESTURE_REFUSED = "This tap couldn't be checked, so nothing happened. Tap it again in Nora's chat.";

/** What a request was opened for, compared exactly when it's taken (key order aside). */
function canonical(action: GestureAction): string {
  switch (action.kind) {
    case "answerAsk":
      return JSON.stringify([action.kind, action.askId, action.revision, action.option]);
    case "confirmAsk":
      return JSON.stringify([action.kind, action.askId, action.revision]);
    case "clearAll":
      return JSON.stringify([action.kind, action.items.map((item) => [item.askId, item.revision])]);
  }
}

export function createGestures(options: { pluginId: string; now?: () => number; log?: (text: string) => void }) {
  const now = options.now ?? Date.now;
  const log = options.log ?? (() => undefined);
  const requests = new Map<string, Request>();
  const sweep = () => {
    for (const [id, request] of requests) if (request.expiresAt <= now()) requests.delete(id);
    while (requests.size > LIMIT) requests.delete(requests.keys().next().value!);
  };
  return {
    /** Step 1: a request for this action, to be sent in `threadId` with these words. */
    open(action: GestureAction, threadId: string, text: string): { requestId: string; text: string; expiresAt: string } {
      sweep();
      const id = `g_${randomBytes(16).toString("hex")}`;
      const expiresAt = now() + GESTURE_TTL_MS;
      requests.set(id, { id, action: structuredClone(action), threadId, text, expiresAt, tap: null });
      return { requestId: id, text, expiresAt: new Date(expiresAt).toISOString() };
    },
    /**
     * Step 2, from bb's dispatch hook: null when this dispatch carries no
     * submission of this plugin's (not a gesture: the hook goes on as
     * usual), "proven" when it's the owner's message for an open request, or
     * a refusal (the message isn't sent).
     */
    prove(context: SubmissionContext): null | "proven" | { refused: string } {
      const submitted = submittedGesture(context, options.pluginId);
      if (submitted === null) {
        // This plugin's submission that names no request: refused too.
        return context.experimental_submission?.pluginId === options.pluginId ? { refused: GESTURE_REFUSED } : null;
      }
      sweep();
      const request = requests.get(submitted);
      if (!request || request.tap !== null) {
        log("Team refused a tray message: its request is unknown, used or expired");
        return { refused: GESTURE_REFUSED };
      }
      const tap = gestureTap(context, { pluginId: options.pluginId, threadId: request.threadId, requestId: request.id, text: request.text }, METHOD[request.action.kind]);
      if (typeof tap === "string") {
        requests.delete(request.id);
        log(`Team refused a tray message for ${request.action.kind}: ${tap}`);
        return { refused: GESTURE_REFUSED };
      }
      request.tap = tap;
      return "proven";
    },
    /** Has bb's dispatch hook seen the owner's message for this request yet? */
    state(requestId: string): "open" | "proven" | "gone" {
      sweep();
      const request = requests.get(requestId);
      return !request ? "gone" : request.tap ? "proven" : "open";
    },
    /**
     * Step 3, in the action's handler: the request's tap, once, if it was
     * proven and opened for exactly this action. Throws otherwise, before
     * anything is decided.
     */
    take(requestId: string | undefined, action: GestureAction): OwnerTap {
      sweep();
      const request = requestId ? requests.get(requestId) : undefined;
      if (!request || request.tap === null) throw new Error(NEEDS_GESTURE);
      requests.delete(request.id);
      if (canonical(request.action) !== canonical(action)) throw new Error("This tap was for something else. Check it again");
      return request.tap;
    },
  };
}
export type Gestures = ReturnType<typeof createGestures>;
