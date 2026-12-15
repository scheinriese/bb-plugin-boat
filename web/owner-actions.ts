// The owner's Ship and Merge from a page. Every surface that offers them (the
// overview's Ready to review, Team's Your move) goes through these, so a tap
// is the same owner request everywhere: it only opens the confirmation in the
// task's chat, and nothing ships or merges until the owner confirms there.
import { experimental_useRpcMutation, useBbNavigate } from "@get-bb/plugin-sdk/app";
import { shipRpcContract } from "../contract-ship";
import { mergeRpcContract } from "../contract-merge";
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
