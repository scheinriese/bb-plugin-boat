// A project's proposed checks in the app (docs/team/SPEC.md §5.12): the
// owner's tap that applies exactly one proposal after a 30-second hold (a UI
// handler, which mints its consent record: src/owner-consent.ts; any bb client
// can call one, so the hold has Cancel and an always-sent notice), Cancel in
// that hold, and withdrawing a proposal; those two change nothing and are open
// to anyone. Proposing is bb's CLI (`--check`), and the
// other way to approve is the owner's own words in the chief's chat.
import { checksRpcContract } from "../contract-auto.ts";
import { ownerHandler } from "./owner-consent.ts";
import { refuse } from "./rpc.ts";
import type { Runtime } from "./runtime.ts";
import { TaskError } from "./service.ts";

export function registerChecksRpc(runtime: Runtime): void {
  const proposals = () => {
    if (!runtime.checkProposals) throw new TaskError("Checks aren't ready yet.", "unavailable");
    return runtime.checkProposals;
  };
  runtime.bb.rpc.register(checksRpcContract, {
    approveChecks: ownerHandler("approveChecks", ({ proposalId, hash }: { proposalId: string; hash: string }, owner) =>
      refuse(async () => {
        const proposal = proposals().list().find((entry) => entry.id === proposalId);
        if (!proposal || proposal.hash !== hash) throw new TaskError("Not approved: those checks were changed or withdrawn since they were shown. Review the ones waiting now.", "approval_stale");
        // The consent and the hold, with nothing awaited between: exactly this proposal, still waiting. It applies
        // after the hold (Cancel in the tray, a notice on the owner's devices), checked again then.
        const held = proposals().hold(proposalId, hash, owner.consent({ kind: "checks", projectId: proposal.projectId, proposalId, hash }));
        const project = runtime.projects.get(proposal.projectId);
        return { projectId: proposal.projectId, projectName: project?.name ?? proposal.projectId, heldUntil: held.until };
      })),
    cancelChecks: ({ proposalId }: { proposalId: string }) =>
      refuse(async () => {
        proposals().cancel(proposalId);
        return { ok: true as const };
      }),
    declineChecks: ({ proposalId }: { proposalId: string }) =>
      refuse(async () => {
        proposals().decline(proposalId);
        return { ok: true as const };
      }),
  } as never);
}
