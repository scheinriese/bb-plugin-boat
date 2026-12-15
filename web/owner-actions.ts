// The owner's Ship, Merge and decision answers from a page. Every surface that
// offers them (the overview, the chat tray, Team's Your move) goes through
// these, so a tap is the same owner request everywhere. Ship and Merge only
// open the confirmation in the task's chat; nothing ships or merges until the
// owner confirms there.
import { useState } from "react";
import { experimental_useRpcMutation, useBbNavigate } from "@get-bb/plugin-sdk/app";
import { toast } from "sonner";
import { rpcContract } from "../contract";
import { shipRpcContract } from "../contract-ship";
import { mergeRpcContract } from "../contract-merge";
import { decisionAnswer } from "../decision-choice";
import { queueDelivery } from "./cards-logic";
import { showError } from "./ui";

/**
 * The owner's Ship, the same from every page: it opens the in-thread
 * confirmation (requestShip) and goes to that chat. Nothing ships until the
 * owner confirms there.
 */
export function useShipRequest() {
  const request = experimental_useRpcMutation({ contract: shipRpcContract, method: "requestShip" });
  const navigate = useBbNavigate();
  return {
    pending: request.isPending,
    run: async (id: string) => {
      try { const result = await request.mutate({ id, from: "page" }); navigate.toThread(result.threadId); }
      catch (error) { showError(error); }
    },
  };
}

/**
 * The owner's Merge from a page: requestMerge opens Harbormaster's Merge
 * confirmation in the task's chat (or the task's Team ask step), then goes
 * there. Nothing merges until the owner confirms there.
 */
export function useMergeRequest() {
  const request = experimental_useRpcMutation({ contract: mergeRpcContract, method: "requestMerge" });
  const navigate = useBbNavigate();
  return {
    pending: request.isPending,
    run: async (id: string) => {
      try { const result = await request.mutate({ id, from: "page" }); navigate.toThread(result.threadId); }
      catch (error) { showError(error); }
    },
  };
}

/**
 * The owner's answer to a Harbormaster decision (boat_needs_you), the same
 * from the overview's card, the chat tray and Your move: a tap is queued for 4
 * seconds with Undo, then answerDecision sends it to the orchestrator's chat.
 * The recommended option accepts the recommendation. A second tap while one
 * is queued or sending is ignored here, and refused by the server from any
 * other surface.
 */
export function useDecisionAnswer(
  id: string,
  recommended: string | null,
  /** Toast the result too, for a row that leaves once it's answered (Your move). */
  { announce = false }: { announce?: boolean } = {},
) {
  const send = experimental_useRpcMutation({ contract: rpcContract, method: "answerDecision" });
  const [queued, setQueued] = useState<null | { cancel: () => boolean; answer: string }>(null);
  const [outcome, setOutcome] = useState<string | null>(null);
  const busy = queued !== null || send.isPending;
  const choose = (answer: string) => {
    if (busy) return;
    const cancel = queueDelivery(async () => {
      setQueued(null);
      try {
        const result = await send.mutate(decisionAnswer(id, answer, recommended));
        const text = result.delivered ? `You chose ${answer}` : "Answer saved. The chat is no longer available for delivery.";
        setOutcome(text);
        if (announce) toast(text, { duration: 3000 });
      } catch (error) {
        showError(error);
      }
    });
    setQueued({ cancel, answer });
    toast("Answer queued", {
      duration: 4000,
      description: answer,
      action: { label: "Undo", onClick: () => { if (cancel()) setQueued(null); } },
    });
  };
  return {
    queued,
    outcome,
    pending: send.isPending,
    busy,
    choose,
    undo: () => { if (queued?.cancel()) setQueued(null); },
  };
}
