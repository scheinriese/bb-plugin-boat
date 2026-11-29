// Render-only host for the Team ask surfaces: a fixed Team state, one composer
// scope, recorded navigation and no mutations. Never reaches a live bb.
export * from "@get-bb/plugin-sdk/app";
import type { TeamState } from "../../contract-team";
let state: TeamState | undefined;
let threadId = "";
export const navigations: string[] = [];
export function setTeamAsksFixture(next: TeamState | undefined, thread: string) {
  state = next;
  threadId = thread;
}
export const definePluginApp = (setup: (app: unknown) => void) => ({
  __bbPluginApp: true as const,
  setup,
});
export const experimental_useRpcQuery = ({ method }: { method: string }) => ({
  data: method === "teamState" ? state : undefined,
  isLoading: false,
  isFetching: false,
  refetch: async () => {},
});
export const experimental_useRpcKeyedQuery = () => ({ data: {} });
export const experimental_useRpcMutation = () => ({
  isPending: false,
  mutate: async () => {
    throw new Error("Rendering fixture cannot mutate");
  },
});
export const useComposer = () => ({
  scope: threadId
    ? { kind: "thread" as const, threadId }
    : { kind: "new-thread" as const, projectId: null },
});
export const useBbNavigate = () => ({
  toThread(id: string) {
    navigations.push(`thread:${id}`);
  },
  toPluginPanel(path: string, options?: { subPath?: string }) {
    navigations.push(`panel:${path}/${options?.subPath ?? ""}`);
  },
  openUrl() {},
});
export const experimental_Icon = ({
  className,
  name,
}: {
  className?: string;
  name?: string;
}) => <span className={className} data-icon={name} aria-hidden="true" />;
