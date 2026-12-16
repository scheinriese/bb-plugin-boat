// Rendering-only host for the task strip and the ⋯ menu (test/entry-points.test.ts):
// thread roles and tasks come from the plugin's own RPC answers in the test.
export * from "@get-bb/plugin-sdk/app";
import type { TaskDto, ThreadRoleDto } from "../../contract";
let roles: Record<string, ThreadRoleDto> = {};
let tasks: Record<string, TaskDto[]> = {};
export function setManageTasksFixture(nextRoles: Record<string, ThreadRoleDto>, nextTasks: Record<string, TaskDto[]>) {
  roles = nextRoles;
  tasks = nextTasks;
}
export const experimental_useRpcQuery = ({ method, input }: { method: string; input?: { threadId?: string | null } }) => ({
  data:
    method === "board"
      ? { needsYou: [], ready: [], running: tasks[input?.threadId ?? ""] ?? [], done: [] }
      : method === "queuedStarts"
        ? { requests: [] }
        : undefined,
  refetch: async () => {},
  isFetching: false,
});
export const experimental_useRpcKeyedQuery = ({ method, keys }: { method: string; keys: readonly string[] }) => ({
  data:
    method === "threadRoles"
      ? Object.fromEntries(keys.map((key) => [key, roles[key]]))
      : method === "tasksByThread"
        ? Object.fromEntries(keys.map((key) => [key, tasks[key] ?? []]))
        : {},
});
export const experimental_useRpcMutation = () => ({ isPending: false, mutate: async () => ({}) });
export const useBbNavigate = () => ({ toThread() {}, toPluginPanel() {}, toCompose() {}, openUrl() {} });
export const useSdk = () => ({ threads: { open() {} } });
export const useComposers = () => [];
export const experimental_useThreadContextKind = () => "banner";
export const experimental_useAppPanel = () => ({ openTab: () => true });
export const experimental_usePluginId = () => "boat";
export const experimental_useSidebarThreads = () => ({ threads: [], projects: [], status: "ready" });
export const experimental_useProviders = () => ({ providers: [] });
export const experimental_Icon = () => null;
export const experimental_ProviderIcon = () => null;
