// The owner's tap as tests make it: through registerOwnerRpc, the way a UI
// RPC handler gets its OwnerTap from bb. There's no other way to mint one.
import { registerOwnerRpc, type OwnerTap } from "../src/owner-consent.ts";
import type { TeamEngine } from "../src/team/engine.ts";
import type { AnswerInput } from "../contract-team.ts";

/** An OwnerTap for one call of the named UI method, from the app or another plugin. */
export function ownerTap(via = "answerAsk", caller: "client" | "plugin" = "client"): OwnerTap {
  let handler: ((input: unknown, context: unknown) => OwnerTap) | undefined;
  const bb = { rpc: { register: (_contract: unknown, handlers: Record<string, typeof handler>) => void (handler = handlers[via]) } };
  registerOwnerRpc(bb as never, { [via]: {} } as never, { [via]: (_input: unknown, owner: OwnerTap) => owner } as never);
  return handler!(null, { experimental_caller: caller === "plugin" ? { kind: "plugin", pluginId: "other" } : { kind: "client" } });
}

/** The owner's tap on an ask's option, as answerAsk records it. */
export function tapAnswer(engine: TeamEngine, input: Omit<AnswerInput, "text" | "surface"> & Partial<Pick<AnswerInput, "text" | "surface">>) {
  const full: AnswerInput = { text: "", surface: "tray", ...input };
  return engine.answer(full, ownerTap("answerAsk").consent({ kind: "ask", askId: full.askId, revision: full.revision, option: full.option }));
}

/** The owner's confirm tap, as confirmAsk records it: bound to the revision and the restated option. */
export function tapConfirm(engine: TeamEngine, askId: string, revision: number, token: string) {
  const option = engine.store.get("ask", askId).answer?.option ?? "";
  return engine.confirm(askId, revision, token, ownerTap("confirmAsk").consent({ kind: "ask", askId, revision, option }));
}

/** The approve callback the Ship and Merge UI handlers pass to their interactions. */
export const approveRequest = (action: "ship" | "merge") => (taskId: string, requestId: string) =>
  ownerTap(action === "ship" ? "requestShip" : "requestMerge").consent({ kind: "task", taskId, action, requestId });
