export * from "@get-bb/plugin-sdk/app";
import type { QueuedStartDto } from "../../contract-start-queue";
let request: QueuedStartDto;
export function setRequest(value: QueuedStartDto) { request = value; }
export const experimental_useRpcQuery = ({ method }: { method: string }) => ({
  data: method === "queuedStart" ? request : method === "queuedStarts" ? { requests: [request] } : method === "relay" ? { agents: [{ provider: "codex", usedPercent: 10, resetsAt: null }] } : undefined,
  isFetching: false, refetch: async () => {},
});
export const experimental_useRpcMutation = () => ({ isPending: false, mutate: async () => { throw Error("Static preview"); } });
export const experimental_useProviders = () => ({ providers: [] });
export const experimental_usePluginId = () => "boat";
export const useBbNavigate = () => ({ toThread() {}, toPluginPanel() {} });
