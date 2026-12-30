export {
  experimental_useRpcQuery,
  experimental_Icon,
} from "./team-preview-sdk";
import type { TeamState } from "../../contract-team";
import type { ExperimentalShortcutPresentation } from "@get-bb/plugin-sdk/app";
import { setTeamFixture } from "./team-preview-sdk";
export const sends: unknown[] = [];
export const navigations: string[] = [];
let failure = "";
export let experimental_useCommandShortcut:
  | ((id: string) => ExperimentalShortcutPresentation | null)
  | undefined;
export function shortcutBinding(
  value: ExperimentalShortcutPresentation | null | undefined,
) {
  experimental_useCommandShortcut =
    value === undefined ? undefined : () => value;
}
export function fixture(state: TeamState, error = "") {
  setTeamFixture(state);
  sends.length = 0;
  navigations.length = 0;
  failure = error;
}
export const experimental_useRpcMutation = () => ({
  isPending: false,
  mutate: async (input: unknown) => {
    sends.push(input);
    if (failure) throw new Error(failure);
    return { threadId: "home-chief", queued: false };
  },
});
export const useBbNavigate = () => ({
  toThread(id: string) {
    navigations.push(`thread:${id}`);
  },
  toPluginPanel(_path: string, options?: { subPath?: string }) {
    navigations.push(`panel:${options?.subPath}`);
  },
});
export const useComposer = () => ({
  scope: { kind: "new-thread" as const, projectId: null },
});
// No composer is on screen in a render test: a tap that decides something
// fails closed with OPEN_NORA, as in a bb window without Nora's chat.
export const useComposers = () => [];
export const ThreadTitle = () => null;
export const UrlLink = () => null;
export const experimental_ProviderIcon = () => null;
export const experimental_useProviders = () => ({});
export const experimental_useSidebarThreads = () => ({});
