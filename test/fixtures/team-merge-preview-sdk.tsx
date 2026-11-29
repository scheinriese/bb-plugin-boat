// Isolated fictional demo. Never contacts bb, GitHub or a provider.
export * from "./team-preview-sdk";
let mutate: (method: string, input: Record<string, unknown>) => Promise<unknown>;
let navigate: (threadId: string) => void;
export function setMergePreviewHost(
  mutation: typeof mutate,
  navigation: typeof navigate,
) { mutate = mutation; navigate = navigation; }
export const experimental_useRpcMutation = ({ method }: { method: string }) => ({
  isPending: false,
  mutate: (input: Record<string, unknown>) => mutate(method, input),
});
export const useBbNavigate = () => ({ toThread: (id: string) => navigate(id), toPluginPanel() {}, openUrl() {} });
const questionHost = {
  shortcuts: new Map(), actionShortcuts: new Map(),
  registerChoiceHandler: () => () => {}, registerActionHandler: () => () => {},
};
export const experimental_useQuestionFormHost = () => questionHost;
