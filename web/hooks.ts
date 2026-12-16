import { useTeam } from "./team";
import { yourMoveCount } from "./team-asks-logic";
// Data hooks over the plugin's RPC contract plus a few small UI hooks.
//
// Live reads refresh when the server invalidates their tags (TAGS in
// contract.ts); they never poll on their own.
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { toast } from "sonner";
import {
  experimental_copyToClipboard,
  experimental_usePluginId,
  experimental_useRpcKeyedQuery,
  experimental_useRpcMutation,
  experimental_useRpcQuery,
  experimental_useSidebarThreads,
  useBbNavigate,
  type ExperimentalBadge,
} from "@get-bb/plugin-sdk/app";
import { attentionCount } from "./cards-logic";
import { rpcContract, type TaskDto, type ThreadRoleDto } from "../contract";
import { PANEL_PATH, orchestratorSubPath, plural, taskSubPath } from "./format";

const EMPTY_TASKS: readonly TaskDto[] = [];
const ALL_SANDBOXES = { all: true } as const;
const CACHED_SETUP = { force: false } as const;

/** The setup checklist (boat sign-in, plan, agents, …); cached about a minute on the server. */
export function useSetup() {
  return experimental_useRpcQuery({ contract: rpcContract, method: "setup", input: CACHED_SETUP });
}

/** Every setting with its value, wherever it lives (bb's list or the plugin's own sections). */
export function useSettingRows() {
  return experimental_useRpcQuery({ contract: rpcContract, method: "settings", input: null });
}

/** Sandbox sizes with what the plan allows. */
export function useSandboxSizes(enabled = true) {
  return experimental_useRpcQuery({ contract: rpcContract, method: "sandboxSizes", input: null, enabled });
}

/** Settings › Sandbox providers and Runs on: each provider's state, and where each project's new work runs. */
export function useSandboxProviders(enabled = true) {
  return experimental_useRpcQuery({ contract: rpcContract, method: "sandboxProviders", input: null, enabled });
}

export function useOverview() {
  return experimental_useRpcQuery({ contract: rpcContract, method: "overview", input: null });
}

export function useSandboxes(enabled = true) {
  return experimental_useRpcQuery({ contract: rpcContract, method: "sandboxes", input: ALL_SANDBOXES, enabled });
}

/** Claude and Codex usage, and which agent runs each orchestrator. */
export function useRelay() {
  return experimental_useRpcQuery({ contract: rpcContract, method: "relay", input: null });
}

export function useOrchestrators(enabled = true) {
  return experimental_useRpcQuery({ contract: rpcContract, method: "orchestrators", input: null, enabled });
}

/** The overview board: one orchestrator's (threadId) or everything (null). */
export function useBoard(threadId: string | null) {
  const input = useMemo(() => ({ threadId }), [threadId]);
  return experimental_useRpcQuery({ contract: rpcContract, method: "board", input });
}

/**
 * A thread's title as plain text: the sidebar's live title, else the one the
 * server looked up for orchestrators; null while unknown.
 */
export function useThreadDisplayTitle(threadId: string | null): string | null {
  const { threads } = experimental_useSidebarThreads();
  const live = threadId === null ? undefined : threads.find((thread) => thread.id === threadId);
  const { data } = useOrchestrators(threadId !== null && live === undefined);
  if (threadId === null) return null;
  if (live) return live.displayTitle;
  return data?.orchestrators.find((entry) => entry.threadId === threadId)?.title ?? null;
}

export function useHosts(enabled = true) {
  return experimental_useRpcQuery({ contract: rpcContract, method: "hosts", input: null, enabled });
}

/** Configured projects (Settings → Plugins → Boat Cloud Agents → Projects). */
export function useProjects() {
  return experimental_useRpcQuery({ contract: rpcContract, method: "projects", input: null });
}

/** The shared orchestrator protocol (Settings → Plugins → Boat Cloud Agents → Orchestrator protocol). */
export function useProtocol() {
  return experimental_useRpcQuery({ contract: rpcContract, method: "protocol", input: null });
}

/** Model and effort per tier and agent, plus the built-in defaults. */
export function useModelTiers() {
  return experimental_useRpcQuery({ contract: rpcContract, method: "modelTiers", input: null });
}

/** What a new orchestrator starts with (agent, its Build model, effort) and which agents it can start on. */
export function useOrchestratorChoices() {
  return experimental_useRpcQuery({ contract: rpcContract, method: "orchestratorChoices", input: null });
}

/** Configured projects plus local bb projects, for the New orchestrator dialog. */
export function useOrchestratorProjects() {
  return experimental_useRpcQuery({ contract: rpcContract, method: "orchestratorProjects", input: null });
}

/** A bb project's GitHub repo and the configured project with that repo (both null for the personal project). */
export function useBbProjectRepo(bbProjectId: string | null) {
  const input = useMemo(() => ({ bbProjectId: bbProjectId ?? "" }), [bbProjectId]);
  return experimental_useRpcQuery({ contract: rpcContract, method: "bbProjectRepo", input, enabled: bbProjectId !== null });
}

export function useTask(id: string | null) {
  const input = useMemo(() => ({ id: id ?? "" }), [id]);
  return experimental_useRpcQuery({ contract: rpcContract, method: "task", input, enabled: id !== null });
}

/** Tasks a thread dispatched, open ones first. One keyed batch per screen. */
export function useThreadTasks(threadId: string): readonly TaskDto[] {
  const keys = useMemo(() => [threadId], [threadId]);
  const { data } = experimental_useRpcKeyedQuery({ contract: rpcContract, method: "tasksByThread", keys });
  return data?.[threadId] ?? EMPTY_TASKS;
}

/** What this chat is to the plugin (rpc threadRoles); undefined while it loads. */
export function useThreadRole(threadId: string): ThreadRoleDto | undefined {
  const keys = useMemo(() => [threadId], [threadId]);
  const { data } = experimental_useRpcKeyedQuery({ contract: rpcContract, method: "threadRoles", keys });
  return data?.[threadId];
}

/** The task that owns this chat, including secondary workspace chats. */
export function useThreadTask(threadId: string): TaskDto | null {
  const keys = useMemo(() => [threadId], [threadId]);
  const { data } = experimental_useRpcKeyedQuery({ contract: rpcContract, method: "threadRoles", keys });
  const role = data?.[threadId];
  return role?.kind === "task" ? role.task : null;
}

/** Required setup failures take priority; healthy setup retains the attention count. */
export function useAttentionBadge(): ExperimentalBadge | null {
  const team=useTeam().data;
  const { data } = useBoard(null);
  const setup=useSetup().data;
  const failed=setup?.ok===false?setup.checks.find(check=>check.required && (check.state==="missing" || check.state==="unknown")):undefined;
  if(failed)return {text:"!",tone:"critical",label:`Cloud agents need attention: ${failed.label}. ${failed.detail}`};
  // Team on: the one count is Your move's rows (asks, Ship and Merge, blockers).
  if(team?.enabled){const count=yourMoveCount(team);return team.workbench||!count?null:{count,tone:"warning",label:`Team: ${count} need you`};}
  const count = data ? attentionCount([...data.ready, ...data.running], data.needsYou) : 0;
  return count === 0 ? null : {count, tone:"warning", label:`Cloud agents: ${count} need you`};
}

/** Current time, re-read every `intervalMs` so relative times stay fresh. */
export function useNow(intervalMs = 30_000): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), intervalMs);
    return () => clearInterval(timer);
  }, [intervalMs]);
  return now;
}

/** Run `callback` every `intervalMs` while `intervalMs` is not null. */
export function useInterval(callback: () => void, intervalMs: number | null): void {
  const saved = useRef(callback);
  useEffect(() => {
    saved.current = callback;
  }, [callback]);
  useEffect(() => {
    if (intervalMs === null) return;
    const timer = setInterval(() => saved.current(), intervalMs);
    return () => clearInterval(timer);
  }, [intervalMs]);
}

export function useCloudAgentsNavigation() {
  const navigate = useBbNavigate();
  return useMemo(
    () => ({
      navigate,
      openTask: (id: string) => navigate.toPluginPanel(PANEL_PATH, { subPath: taskSubPath(id) }),
      /** An orchestrator's board ("orchestrator/<threadId>"). */
      openOrchestrator: (threadId: string) =>
        navigate.toPluginPanel(PANEL_PATH, { subPath: orchestratorSubPath(threadId) }),
      openOverview: () => navigate.toPluginPanel(PANEL_PATH, { subPath: "" }),
    }),
    [navigate],
  );
}

export function useCopy() {
  return useCallback(async (text: string, success: string) => {
    const ok = await experimental_copyToClipboard({ text });
    if (ok) toast.success(success);
    else toast.error("Couldn't copy to the clipboard");
  }, []);
}

/**
 * Account-level UI state (the plugin's storage, the same on every device):
 * today, whether the orchestrator card is hidden.
 */
export function useUiState() {
  return experimental_useRpcQuery({ contract: rpcContract, method: "uiState", input: null });
}

/**
 * The orchestrator card's hidden flag, for the account (undefined while it
 * loads; false when it can't be read). A change shows at once in this
 * window and is rolled back if the save fails (which rejects); other open
 * pages refresh when the server says it changed.
 */
export function useOrchestratorCardHidden(): [boolean | undefined, (hidden: boolean) => Promise<void>] {
  const { data, error } = useUiState();
  const save = experimental_useRpcMutation({
    contract: rpcContract,
    method: "saveUiState",
    optimistic: (input, cache) => cache.update("uiState", null, (current) => ({ ...current, ...input })),
  });
  const { mutate } = save;
  const set = useCallback(
    async (hidden: boolean) => {
      await mutate({ hideOrchestratorCard: hidden });
    },
    [mutate],
  );
  return [data?.hideOrchestratorCard ?? (error ? false : undefined), set];
}

/**
 * A yes/no the user chose on this device (a note they've read), kept in
 * localStorage under the plugin's id.
 */
export function useStoredFlag(name: string): [boolean, (value: boolean) => void] {
  const pluginId = experimental_usePluginId();
  const key = `${pluginId}:${name}`;
  const read = () => {
    try {
      return globalThis.localStorage?.getItem(key) === "1";
    } catch {
      return false;
    }
  };
  const [value, setValue] = useState(read);
  const set = useCallback(
    (next: boolean) => {
      setValue(next);
      try {
        if (next) globalThis.localStorage?.setItem(key, "1");
        else globalThis.localStorage?.removeItem(key);
      } catch {
        // Private mode or storage off: it holds for this visit.
      }
    },
    [key],
  );
  return [value, set];
}
