// Auto delivery in the app (docs/team/SPEC.md §5.12): Project settings →
// Delivery's state, how to turn it on (the owner's own words in the
// orchestrator chat: no tap here can, since bb can't tell its app from a CLI
// client), the hold's Cancel, the project's kill switch and Pause all, its
// recent audit, and Your move's Undo (the owner's tap, a UI handler that
// mints its consent record). Turning off and pausing are open to anyone.
import { useEffect, useState } from "react";
import { experimental_useRpcMutation, experimental_useRpcQuery, useBbNavigate } from "@get-bb/plugin-sdk/app";
import { toast } from "sonner";
import { AUTO_DELIVERY_LABEL, AUTO_ON_PHRASE, autoShipRpcContract, type AutoShipEntry, type AutoShipProject } from "../contract-auto";
import type { ProjectDto } from "../contract";
import { Button } from "../components/ui/button";
import { cn } from "../lib/utils";
import { PANEL_PATH } from "./format";
import { requestProjectDelivery } from "./project-editor-session";
import { ageText } from "./team-asks-logic";
import { showError } from "./ui";

const ACTION = "h-[26px] rounded-md border-[color:var(--boat-action-border)] px-2.5 py-1 text-xs leading-4 dark:text-[#D0D0D0]";

/** Open Project settings → <project> → Delivery (Your move's link to the kill switch). */
export function useOpenDelivery() {
  const navigate = useBbNavigate();
  return (projectId: string) => {
    requestProjectDelivery(projectId);
    navigate.toPluginPanel(PANEL_PATH, { subPath: "projects" });
  };
}

/** Your move's Undo: the owner's tap, a revert commit or a revert pull request. */
export function useAutoShipUndo() {
  const undo = experimental_useRpcMutation({ contract: autoShipRpcContract, method: "undoAutoShip" });
  return {
    pending: undo.isPending,
    run: async (entryId: string) => {
      try {
        const entry = await undo.mutate({ entryId });
        toast(entry.undoRef?.startsWith("https://") ? "Opened a revert pull request: merge it to finish the undo." : "Reverted on the base branch.", { duration: 4000 });
      } catch (error) {
        showError(error);
      }
    },
  };
}

/** What an audit line says, in the panel. */
export function entryText(entry: AutoShipEntry): string {
  const title = entry.title ?? "a task";
  // The owner's words in the chief's chat, rather than the orchestrator chat or a policy (docs/team/SPEC.md §5.13).
  const chief = entry.by === "chief";
  switch (entry.kind) {
    case "on":
      return `Turned on from ${chief ? "the chief's chat" : "the orchestrator chat"} ${entry.detail ?? ""}`.trim();
    case "resumed":
      return `Resumed from ${chief ? "the chief's chat" : "the orchestrator chat"} ${entry.detail ?? ""}`.trim();
    case "off":
      return entry.by === "plugin" ? (entry.detail ?? "Turned off") : entry.by === "agent" ? "Turned off by an agent" : "Turned off";
    case "paused":
      return "Paused";
    case "paused-all":
      return "Paused all auto-ships";
    case "shipped":
      return `${chief || entry.by === "chat" ? "Shipped with your OK" : "Shipped automatically"}: ${title}`;
    case "merged":
      return `${chief ? "Merged with your OK" : "Merged automatically"}: ${title}`;
    case "stopped":
      return `Stopped on its way: ${title}`;
    case "failed":
      return `${chief || entry.by === "chat" ? "Ship failed" : "Auto-ship failed"}: ${title}`;
    case "undone":
      return `Undone: ${title}`;
    case "undo-failed":
      return `Undo failed: ${title}`;
  }
}

/** Seconds left until `at`, ticking. */
function useSecondsLeft(at: string | null | undefined): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!at) return;
    const timer = setInterval(() => setNow(Date.now()), 500);
    return () => clearInterval(timer);
  }, [at]);
  return at ? Math.max(0, Math.ceil((Date.parse(at) - now) / 1000)) : 0;
}

/**
 * Project settings → Delivery, when Ships automatically is chosen or on.
 * Nothing here turns auto-ship on or resumes it: bb can't tell a tap in its
 * app from an agent using the bb CLI, so only the owner's own words in the
 * project's orchestrator chat do. This panel says so, links to that chat,
 * and holds the kill switches (Cancel, Pause, Turn off, Pause all), which
 * only make delivery stricter. `choosing`: picked in the editor but not on.
 * `onKeep`: back to the per-item OK.
 */
export function AutoShipDelivery({ project, choosing, onKeep, preview }: { project: ProjectDto; choosing: boolean; onKeep(): void; preview?: { state: AutoShipProject; entries: AutoShipEntry[] } }) {
  const query = experimental_useRpcQuery({ contract: autoShipRpcContract, method: "autoShipState", input: { projectId: project.id } });
  const disable = experimental_useRpcMutation({ contract: autoShipRpcContract, method: "disableAutoShip" });
  const pause = experimental_useRpcMutation({ contract: autoShipRpcContract, method: "pauseAutoShip" });
  const pauseAll = experimental_useRpcMutation({ contract: autoShipRpcContract, method: "pauseAllAutoShips" });
  const navigate = useBbNavigate();
  const state = preview?.state ?? query.data?.projects[0] ?? null;
  const entries = preview?.entries ?? query.data?.entries ?? [];
  const startsIn = useSecondsLeft(state?.state === "starting" ? state.policy?.effectiveAt : null);
  const busy = disable.isPending || pause.isPending || pauseAll.isPending;
  const run = async (action: () => Promise<unknown>, done?: string) => {
    try {
      await action();
      if (done) toast(done, { duration: 3000 });
    } catch (error) {
      showError(error);
    }
  };
  const base = project.repos[0]?.baseBranch ?? "main";
  const lands = (state?.landing ?? (project.delivery === "pr" ? "pr" : "push")) === "pr" ? "their pull requests merge" : `work ships to ${base}`;
  const chat = state?.orchestratorThreadId ?? null;
  const openChat = chat ? (
    <Button type="button" size="sm" variant="outline" className={ACTION} onClick={() => navigate.toThread(chat)}>
      Open its chat
    </Button>
  ) : null;
  const off = !state || state.state === "off";
  if (off && !choosing) return null;
  return (
    <div className="boat-auto-ship space-y-2 rounded-lg border border-[color:var(--project-input-border)] px-3 py-2.5" data-state={off ? "asking" : state!.state}>
      {off ? (
        <>
          <p className="text-[13px] font-medium leading-[18px] text-[color:var(--boat-heading)]">{AUTO_DELIVERY_LABEL}</p>
          <p className="text-xs leading-[17px] text-[color:var(--project-secondary)]">
            {project.name}'s {lands} without asking you each time, once a separate review task approves the exact commits and the checks pass on them{(state?.landing ?? project.delivery) === "pr" ? " on GitHub" : " (Harbormaster runs them itself)"}. A failure still reaches you. Discards, paid starts, Frontier at max and the largest sandboxes stay yours, and branch rules and required reviews still apply.
          </p>
          <p className="text-xs leading-[17px] text-[color:var(--boat-heading)]">
            To turn it on, send this in {chat ? `${project.name}'s orchestrator` : "this project's orchestrator"} chat, as a message of its own: <span className="font-medium">{AUTO_ON_PHRASE}</span>. This page can only turn it off: bb can't tell a tap here from an agent using the bb CLI.
          </p>
          <div className="flex flex-wrap gap-2">
            {openChat}
            <Button type="button" size="sm" variant="outline" className={ACTION} disabled={busy} onClick={onKeep}>
              Keep asking me
            </Button>
          </div>
        </>
      ) : (
        <>
          <div className="flex flex-wrap items-center gap-2">
            <span className="boat-auto-ship-dot" data-state={state!.state} aria-hidden />
            <p className="min-w-0 flex-1 text-[13px] leading-[18px] text-[color:var(--boat-heading)]">
              {state!.state === "starting"
                ? `Auto-ship turns on in ${startsIn} s`
                : state!.state === "paused"
                  ? "Auto-ship is paused"
                  : `Auto-ship is on: ${lands} after independent review`}
            </p>
            {state!.state === "starting" ? (
              <Button type="button" size="sm" variant="outline" className={ACTION} disabled={busy} onClick={() => void run(() => disable.mutate({ projectId: project.id }), "Auto-ship cancelled")}>
                Cancel
              </Button>
            ) : state!.state === "on" ? (
              <Button type="button" size="sm" variant="outline" className={ACTION} disabled={busy} onClick={() => void run(() => pause.mutate({ projectId: project.id }), "Auto-ship paused")}>
                Pause
              </Button>
            ) : null}
            {state!.state !== "starting" && (
              <Button type="button" size="sm" variant="outline" className={ACTION} disabled={busy} onClick={() => void run(() => disable.mutate({ projectId: project.id }), "Auto-ship turned off")}>
                Turn off
              </Button>
            )}
          </div>
          {state!.state === "paused" && (
            <div className="flex flex-wrap items-center gap-2">
              <p className="min-w-0 flex-1 text-xs leading-4 text-[color:var(--project-secondary)]">To resume it, send “Resume auto-ship” in the orchestrator's chat, as a message of its own.</p>
              {openChat}
            </div>
          )}
          {state!.policy?.quote && <p className="text-xs leading-4 text-[color:var(--project-secondary)]">You asked for it in the orchestrator chat: “{state!.policy.quote}”</p>}
          {state!.held.map((held) => (
            <HeldShip key={held.taskId} title={held.title} phase={held.phase} until={held.until} />
          ))}
          {entries.length > 0 && (
            <ul className="space-y-0.5 text-xs leading-4 text-[color:var(--project-secondary)]" aria-label="Auto-ship activity">
              {entries.slice(0, 5).map((entry) => (
                <li key={entry.id} className="flex gap-2">
                  <span className="min-w-0 flex-1 truncate" title={entry.detail ?? undefined}>{entryText(entry)}</span>
                  <span className="shrink-0 text-muted-foreground">{ageText(entry.at, Date.now())}</span>
                </li>
              ))}
            </ul>
          )}
        </>
      )}
      <div className="flex flex-wrap items-center gap-2 border-t border-[color:var(--project-input-border)] pt-2">
        <p className="min-w-0 flex-1 text-xs leading-4 text-muted-foreground">Stops every project's automatic ships at once, including ones on their way. Each resumes only when you say so in its chat.</p>
        <Button type="button" size="sm" variant="outline" className={ACTION} disabled={busy} onClick={() => void run(() => pauseAll.mutate({}), "All auto-ships paused")}>
          Pause all auto-ships
        </Button>
      </div>
    </div>
  );
}

function HeldShip({ title, phase, until }: { title: string; phase: "checks" | "hold" | "shipping"; until: string | null }) {
  const left = useSecondsLeft(phase === "hold" ? until : null);
  const text = phase === "checks" ? `Running the checks: ${title}. Pause stops it.` : phase === "hold" ? `Shipping in ${left} s: ${title}. Pause stops it.` : `Shipping now: ${title}`;
  return <p className="text-xs leading-4 text-[color:var(--project-cost)]">{text}</p>;
}
