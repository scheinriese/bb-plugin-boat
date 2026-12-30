// Render-only host for the Team ask surfaces: a fixed Team state, one composer
// scope, recorded navigation, and mutations only when a test records them.
// Never reaches a live bb.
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
/** A mutation the page asked for: the method and its input, nothing ran. */
export const mutations: { method: string; input: unknown }[] = [];
let reply: ((method: string, input: unknown) => unknown) | null = null;
/** Record mutations and answer them with `next` (null: mutating throws). */
export function setTeamMutations(
  next: ((method: string, input: unknown) => unknown) | null,
) {
  reply = next;
  mutations.length = 0;
  taps.length = 0;
  typed = "";
  setNoraOnScreen(true);
}
/**
 * Taps proven the way src/team/gestures.ts proves them: the one-time request
 * (openOwnerGesture), the tray's message sent through Nora's composer with
 * its id, then the check (ownerGestureState). Kept apart from `mutations`, so
 * a test reads what the page asked for and, here, how each tap was proven.
 */
export const taps: { requestId: string; action: unknown; sent: { text: string; data: unknown } | null }[] = [];
const NORA = "home-nora";
let typed = "";
function gesture(method: string, input: unknown) {
  if (method === "openOwnerGesture") {
    const requestId = `g_${(taps.length + 1).toString(16).padStart(32, "0")}`;
    taps.push({ requestId, action: input, sent: null });
    return { requestId, text: `[team · tap] ${requestId} [/team]`, threadId: NORA, expiresAt: "2099-01-01T00:00:00Z" };
  }
  const tap = taps.find((t) => t.requestId === (input as { requestId: string }).requestId);
  return { state: tap?.sent?.text === `[team · tap] ${tap?.requestId} [/team]` ? "proven" : "gone" };
}
export const experimental_useRpcMutation = ({ method }: { method: string }) => ({
  isPending: false,
  mutate: async (input: unknown) => {
    if (!reply) throw new Error("Rendering fixture cannot mutate");
    if (method === "openOwnerGesture" || method === "ownerGestureState") return gesture(method, input);
    mutations.push({ method, input });
    return reply(method, input);
  },
});
/** Nora's composer: what it sends is the tray's message, and the owner's draft comes back. */
const nora = {
  scope: { kind: "thread" as const, threadId: NORA },
  get draft() {
    return { text: typed, mentions: [], attachments: [] };
  },
  replace({ text }: { text: string }) {
    typed = text;
  },
  async submit(options?: { experimental_data?: { boatGesture?: string } }) {
    const tap = taps.find((t) => t.requestId === options?.experimental_data?.boatGesture);
    if (tap) tap.sent = { text: typed, data: options?.experimental_data };
  },
};
/** The owner's own draft in Nora's chat, which a tap must leave as it was. */
export const noraDraft = () => typed;
export function setNoraDraft(text: string) {
  typed = text;
}
export const useComposer = () => ({
  scope: threadId
    ? { kind: "thread" as const, threadId }
    : { kind: "new-thread" as const, projectId: null },
});
// Nora's composer is on screen (a tap there proves it's the owner) unless a
// test takes it away: then a tap that decides something fails closed.
// One live list, as bb's is: a page rendered once sees the change.
const composers: (typeof nora)[] = [nora];
export const useComposers = () => composers;
export function setNoraOnScreen(on: boolean) {
  composers.splice(0, composers.length, ...(on ? [nora] : []));
}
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
