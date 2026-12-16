// Project settings → Delivery and Your move's Undo (docs/team/SPEC.md §5.12).
// Turning auto on, resuming it and Undo are the owner's taps: UI handlers
// that mint the owner's consent record (src/owner-consent.ts), which no agent
// tool can make. Turning it off and both kill switches make delivery
// stricter, so any caller may.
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
    enableAutoShip: ownerHandler("enableAutoShip", ({ projectId }: { projectId: string }, owner) =>
      refuse(async () => auto().enableFromSettings(projectId, owner.consent({ kind: "policy", projectId, mode: "auto" })))),
    disableAutoShip: ({ projectId }: { projectId: string }) => refuse(async () => auto().turnOff(projectId, "settings")),
    pauseAutoShip: ({ projectId }: { projectId: string }) => refuse(async () => auto().pause(projectId, "settings")),
    resumeAutoShip: ownerHandler("resumeAutoShip", ({ projectId }: { projectId: string }, owner) =>
      refuse(async () => auto().resume(projectId, owner.consent({ kind: "policy", projectId, mode: "auto" })))),
    pauseAllAutoShips: () => refuse(async () => ({ pausedAll: auto().pauseAll("settings") })),
    resumeAllAutoShips: ownerHandler("resumeAllAutoShips", (_input: Record<string, never>, owner) =>
      refuse(async () => ({ pausedAll: auto().resumeAll(owner.consent({ kind: "policy", projectId: "*", mode: "auto" })) }))),
    undoAutoShip: ownerHandler("undoAutoShip", ({ entryId }: { entryId: string }, owner) =>
      refuse(async () => auto().undo(entryId, owner.consent({ kind: "undo", auditId: entryId })))),
  } as never);
}
