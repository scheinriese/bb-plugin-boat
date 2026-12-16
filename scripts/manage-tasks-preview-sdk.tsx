// Rendering-only host for the Manage tasks preview: one chat that started six
// fake tasks, no bb, RPC or provider calls. ?thread=chief makes it the Team
// chief's home chat (a Team chat where the contract knows them).
export * from "@get-bb/plugin-sdk/app";
import type { AnchorHTMLAttributes } from "react";
import { threadRoleSchema } from "../contract";

const params = new URLSearchParams(location.search);
export const THREAD = params.get("thread") === "chief" ? "home-chief" : "thr_plain";
export const PROJECT_ID = "proj_web";
const teamKnown = threadRoleSchema.safeParse({ kind: "team" }).success;

const at = "2026-12-16T09:00:00.000Z";
const task = (n: number, title: string, ready: boolean) => ({
  id: `t_00000${n}`, title, compactTitle: null, role: "implement", status: ready ? "idle" : "running",
  orchestratorThreadId: THREAD, source: { kind: "chat", threadId: THREAD, title: "Checkout fixes" },
  projectId: "storefront", repo: "acme/web", branch: `boat/t_00000${n}`, baseBranch: "main", sandboxId: `bx_00${n}`,
  conversationId: null, provider: "claude", claudePaidContinuation: false, claudePaidContinuationRevoked: false,
  claudeNormalRouting: false, purpose: null, designClaudePreference: false, model: null, reasoningEffort: null,
  tier: null, reason: null, runner: "chat", threadId: `thr_task${n}`, phase: ready ? "ready" : "working",
  macRentalPending: false, readyNote: null, latestReview: null, previewUrl: null, delivery: "pr", unshipped: null,
  canShip: false, untrustedRepo: false, movingToChat: false, parentTaskId: null, prUrl: null, error: null,
  providerFailure: null, turns: 1, ownsSandbox: true, createdAt: at, updatedAt: at, finishedAt: ready ? at : null,
  reportStatus: null, verdict: null, excerpt: null,
});
const TASKS = [
  task(1, "Fix the coupon rounding", true),
  task(2, "Fix the empty-cart crash", true),
  task(3, "Fix the tax total on refunds", false),
  task(4, "Fix the address autofill", false),
  task(5, "Fix the slow payment step", false),
  task(6, "Fix the flaky checkout test", false),
];
const PROJECT = {
  id: "storefront", name: "Storefront", repos: [{ repo: "acme/web", baseBranch: "main" }, { repo: "acme/api", baseBranch: "main" }],
  delivery: "pr", environment: null, snapshot: null, rules: "", createdAt: at, updatedAt: at,
};

const QUERIES: Record<string, () => unknown> = {
  board: () => ({ needsYou: [], ready: TASKS.filter((t) => t.phase === "ready"), running: TASKS.filter((t) => t.phase !== "ready"), done: [] }),
  queuedStarts: () => ({ requests: [] }),
  projects: () => ({ projects: [PROJECT] }),
  orchestrators: () => ({ orchestrators: [] }),
  bbProjectRepo: () => ({ repo: "acme/web", projectId: "storefront" }),
};
const KEYED: Record<string, (key: string) => unknown> = {
  threadRoles: (key) => ({ kind: key === "home-chief" && teamKnown ? "team" : "chat" }),
  tasksByThread: () => TASKS,
};

const result = (data: unknown) => ({ data, error: null, isLoading: false, isFetching: false, refetch: async () => ({ data }) });
export const experimental_useRpcQuery = ({ method, enabled = true }: { method: string; enabled?: boolean }) =>
  result(enabled ? QUERIES[method]?.() : undefined);
export const experimental_useRpcKeyedQuery = ({ method, keys, enabled = true }: { method: string; keys: readonly string[]; enabled?: boolean }) =>
  result(enabled && KEYED[method] ? Object.fromEntries(keys.map((key) => [key, KEYED[method]!(key)])) : undefined);
export const experimental_useRpcMutation = () => ({ isPending: false, mutate: async () => ({ ok: true }) });
const nowhere = () => {};
export const useBbNavigate = () => ({ toThread: nowhere, toPluginPanel: nowhere, toCompose: nowhere, openUrl: nowhere });
export const useComposer = () => ({ scope: { kind: "thread", threadId: THREAD } });
export const useBbContext = () => ({ projectId: PROJECT_ID, threadId: THREAD });
export const experimental_useThreadContextKind = () => "banner";
export const experimental_useAppPanel = () => ({ openTab: () => true });
export const experimental_usePluginId = () => "boat";
export const experimental_copyToClipboard = async () => true;
export const experimental_useSidebarThreads = () => ({ threads: [], projects: [], status: "ready" });
/** bb's own SDK calls (a sandbox's power state) never answer here. */
const silent: any = new Proxy(function () {}, { get: () => silent, apply: () => new Promise(() => {}) });
export const useSdk = () => silent;
export const useComposers = () => [];
export const UrlLink = ({ children, ...props }: AnchorHTMLAttributes<HTMLAnchorElement>) => <a {...props}>{children}</a>;

// bb draws its own icons; these are lucide outlines for the ones on screen.
const PATHS: Record<string, string> = {
  Workflow: "M5 3h4a2 2 0 0 1 2 2v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2M7 11v4a2 2 0 0 0 2 2h4M15 13h4a2 2 0 0 1 2 2v4a2 2 0 0 1-2 2h-4a2 2 0 0 1-2-2v-4a2 2 0 0 1 2-2",
  ComputerCloud: "M4 3h16a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2M8 21h8M12 17v4",
  ChevronDown: "M6 9l6 6 6-6", ChevronUp: "M18 15l-6-6-6 6",
  Code: "M16 18l6-6-6-6M8 6l-6 6 6 6", Eye: "M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7S2 12 2 12M12 9a3 3 0 1 0 0 6 3 3 0 0 0 0-6",
  MessageSquare: "M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z",
  Plus: "M12 5v14M5 12h14", X: "M18 6L6 18M6 6l12 12", Check: "M20 6L9 17l-5-5",
  Pencil: "M12 20h9M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4z", Pin: "M12 17v5M9 10.8V4h6v6.8l3 3.2v2H6v-2z",
  Archive: "M2 4h20v5H2zM4 9v9a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V9M10 13h4",
  MoreHorizontal: "M5 12h.01M12 12h.01M19 12h.01", ChevronLeft: "M15 18l-6-6 6-6", ArrowUp: "M12 19V5M5 12l7-7 7 7",
};
export const experimental_Icon = ({ name, className }: { name: string; className?: string }) => (
  <svg className={className} data-icon-root="" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"
    strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" width="16" height="16">
    <path d={PATHS[name] ?? "M12 8a4 4 0 1 0 0 8 4 4 0 0 0 0-8"} />
  </svg>
);
