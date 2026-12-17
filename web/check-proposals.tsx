// A project's proposed checks in the tray and Your move (docs/team/SPEC.md
// §5.12): its exact commands, what they replace, Approve (the owner's tap: a
// UI handler that mints its consent for exactly this proposal, its id and
// hash; it applies after a 30-second hold, with Cancel here) and Not now
// (withdraws it; nothing changes). Nothing here proposes checks or applies
// them any other way.
import { experimental_useRpcMutation } from "@get-bb/plugin-sdk/app";
import { toast } from "sonner";
import { checksRpcContract, type CheckProposalView } from "../contract-auto";
import { showError } from "./ui";

/** Approve (the owner's tap), Cancel in its hold, or Not now, for one proposal at a time. */
export function useCheckProposal() {
  const approve = experimental_useRpcMutation({ contract: checksRpcContract, method: "approveChecks" });
  const cancel = experimental_useRpcMutation({ contract: checksRpcContract, method: "cancelChecks" });
  const decline = experimental_useRpcMutation({ contract: checksRpcContract, method: "declineChecks" });
  return {
    pending: approve.isPending || cancel.isPending || decline.isPending,
    approve: async (proposal: CheckProposalView) => {
      try {
        const held = await approve.mutate({ proposalId: proposal.id, hash: proposal.hash });
        const seconds = Math.max(1, Math.round((Date.parse(held.heldUntil) - Date.now()) / 1000));
        toast(`${held.projectName}'s checks apply in ${seconds} s. If auto-ship is on, it turns off until you turn it on again.`, { duration: 5000 });
      } catch (error) {
        showError(error);
      }
    },
    cancel: async (proposal: CheckProposalView) => {
      try {
        await cancel.mutate({ proposalId: proposal.id });
      } catch (error) {
        showError(error);
      }
    },
    decline: async (proposal: CheckProposalView) => {
      try {
        await decline.mutate({ proposalId: proposal.id });
        toast("Not applied: those checks were withdrawn.", { duration: 3000 });
      } catch (error) {
        showError(error);
      }
    },
  };
}

/** Whole seconds until a tapped approval applies; null when it isn't held (or its hold is over). */
export function checksHeldSeconds(proposal: CheckProposalView, now: number): number | null {
  if (!proposal.heldUntil) return null;
  const left = Date.parse(proposal.heldUntil) - now;
  return left > 0 ? Math.ceil(left / 1000) : null;
}

/** What a proposal replaces, in one line. */
export function checksNowText(proposal: CheckProposalView): string {
  return proposal.current.length
    ? `It runs now: ${proposal.current.map((check) => `${check.name} (${check.command})`).join(", ")}.`
    : "It runs now: the approved commit's package.json scripts.";
}

/** The proposed checks exactly as they'd run, in order, and what they replace. */
export function CheckProposalLines({ proposal }: { proposal: CheckProposalView }) {
  return (
    <>
      {proposal.checks.length > 0 ? (
        <ol className="team-checks" aria-label={`Checks proposed for ${proposal.projectName}`}>
          {proposal.checks.map((check) => (
            <li key={check.name}>
              <span className="team-check-name">{check.name}</span>
              <code>{check.command}</code>
            </li>
          ))}
        </ol>
      ) : (
        <p className="team-notice">Back to the approved commit's package.json scripts (test, typecheck, build).</p>
      )}
      <p className="team-notice">{checksNowText(proposal)}</p>
    </>
  );
}
