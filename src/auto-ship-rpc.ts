// Project settings → Delivery and Your move's Undo (docs/team/SPEC.md §5.12).
// Nothing here turns auto-ship on or resumes it: bb tells a plugin's RPC
// handler only "a client" for its app and its CLI alike, so a tap can't be
// told from an agent with CLI access. Only the owner's own words in the
// project's orchestrator chat turn it on (boat_delivery_policy). Turning it
// off and both kill switches make delivery stricter, so any caller may. Undo
// is a UI handler (its consent record): a revert, never forced.
import { autoShipRpcContract } from "../contract-auto.ts";
import { ownerHandler } from "./owner-consent.ts";
import { refuse } from "./rpc.ts";
import type { Runtime } from "./runtime.ts";
import { TaskError } from "./service.ts";

export function registerAutoShipRpc(runtime: Runtime): void {
  const auto = () => {
    if (!runtime.autoShip) throw new TaskError("Auto delivery isn't ready yet.", "unavailable");
    return runtime.autoShip;
  };
  runtime.bb.rpc.register(autoShipRpcContract, {
    autoShipState: ({ projectId }: { projectId?: string }) => refuse(async () => auto().state(projectId)),
    disableAutoShip: ({ projectId }: { projectId: string }) => refuse(async () => auto().turnOff(projectId, "settings")),
    pauseAutoShip: ({ projectId }: { projectId: string }) => refuse(async () => auto().pause(projectId, "settings")),
    pauseAllAutoShips: () => refuse(async () => ({ paused: auto().pauseAll("settings") })),
    undoAutoShip: ownerHandler("undoAutoShip", ({ entryId }: { entryId: string }, owner) =>
      refuse(async () => auto().undo(entryId, owner.consent({ kind: "undo", auditId: entryId })))),
  } as never);
}
