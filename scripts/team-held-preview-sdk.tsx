// Browser host stand-ins for the isolated held-send preview only.
import { useState } from "react";
export const experimental_useRpcQuery = () => ({ data: undefined });
export const useBbNavigate = () => ({ toThread() {}, toPluginPanel() {} });
export const useComposer = () => ({ scope: { kind: "new-thread" } });
async function fixtureCall(method: string, input: unknown) {
  const id = document.body.dataset.fixture;
  const response = await fetch(`/fixture/mutate?id=${id}`, {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ method, input }),
  });
  const result = await response.json();
  if (!response.ok) throw new Error(result.error);
  window.dispatchEvent(new Event("fixture-changed"));
  return result;
}
/** Nora's chat's composer, as bb's app has it on screen: its submit sends the draft, which the fixture's dispatch hook reads. */
let draft = { text: "", mentions: [] as unknown[], attachments: [] as unknown[] };
const noraComposer = {
  scope: { kind: "thread", threadId: "home-nora" },
  get draft() { return draft; },
  replace(next: { text: string; mentions: unknown[]; attachments?: unknown[] }) { draft = { attachments: draft.attachments, ...next }; },
  async submit(options: { experimental_data?: unknown }) {
    await fixtureCall("composerSubmit", { threadId: "home-nora", text: draft.text, data: options.experimental_data ?? null });
    draft = { text: "", mentions: [], attachments: [] };
  },
};
export const useComposers = () => [noraComposer];
export const experimental_useRpcMutation = ({ method }: { method: string }) => {
  const [isPending, pending] = useState(false);
  return { isPending, async mutate(input: unknown) {
    pending(true);
    try {
      return await fixtureCall(method, input);
    } finally { pending(false); }
  } };
};
const paths: Record<string, string> = {
  Clock: "M12 3a9 9 0 1 0 0 18a9 9 0 1 0 0-18M12 7v5l3 2",
  Check: "M4 12.5l5 5L20 6.5", Lock: "M5 11V8a7 7 0 0 1 14 0v3M4 11h16v10H4z",
  ArrowRight: "M4 12h16M14 6l6 6-6 6", ChevronRight: "M9 6l6 6-6 6",
};
export const experimental_Icon = ({ name, className }: { name: string; className?: string }) =>
  <svg className={className} data-icon-root="" viewBox="0 0 24 24" fill="none"
    stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <path d={paths[name] ?? ""} />
  </svg>;
export const ThreadTitle = () => null;
export const UrlLink = () => null;
export const experimental_ProviderIcon = () => null;
export const experimental_useProviders = () => ({ data: [] });
export const experimental_useSidebarThreads = () => ({ data: [] });
