// Auto delivery in the app (docs/team/SPEC.md §5.12): Project settings →
// Delivery's switch, its hold with Cancel, the project's kill switch and
// Pause all, its recent audit, and Your move's Undo. Turning on, resuming and
// Undo are the owner's taps (UI handlers that mint their consent record);
// turning off and pausing are open to anyone.
import { useEffect, useState } from "react";
import { experimental_useRpcMutation, experimental_useRpcQuery, useBbNavigate } from "@get-bb/plugin-sdk/app";
import { toast } from "sonner";
import { AUTO_DELIVERY_LABEL, autoShipRpcContract, type AutoShipEntry, type AutoShipProject } from "../contract-auto";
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
  switch (entry.kind) {
    case "on":
      return entry.by === "chat" ? `Turned on from the orchestrator chat ${entry.detail ?? ""}`.trim() : "Turned on here";
    case "resumed":
      return "Resumed";
    case "off":
      return entry.by === "agent" ? "Turned off by an agent" : "Turned off";
    case "paused":
      return "Paused";
    case "paused-all":
      return "Paused all auto-ships";
    case "resumed-all":
      return "Resumed all auto-ships";
    case "shipped":
      return `Shipped automatically: ${title}`;
    case "merged":
      return `Merged automatically: ${title}`;
    case "stopped":
      return `Stopped in its hold: ${title}`;
    case "failed":
      return `Auto-ship failed: ${title}`;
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
 * `choosing`: picked in the editor but not on yet (asks first). `onKeep`:
 * back to the per-item OK.
 */
export function AutoShipDelivery({ project, choosing, onKeep, preview }: { project: ProjectDto; choosing: boolean; onKeep(): void; preview?: { state: AutoShipProject; pausedAll: string | null; entries: AutoShipEntry[] } }) {
  const query = experimental_useRpcQuery({ contract: autoShipRpcContract, method: "autoShipState", input: { projectId: project.id } });
  const enable = experimental_useRpcMutation({ contract: autoShipRpcContract, method: "enableAutoShip" });
  const disable = experimental_useRpcMutation({ contract: autoShipRpcContract, method: "disableAutoShip" });
  const pause = experimental_useRpcMutation({ contract: autoShipRpcContract, method: "pauseAutoShip" });
  const resume = experimental_useRpcMutation({ contract: autoShipRpcContract, method: "resumeAutoShip" });
  const pauseAll = experimental_useRpcMutation({ contract: autoShipRpcContract, method: "pauseAllAutoShips" });
  const resumeAll = experimental_useRpcMutation({ contract: autoShipRpcContract, method: "resumeAllAutoShips" });
  const state = preview?.state ?? query.data?.projects[0] ?? null;
  const pausedAll = preview ? preview.pausedAll : (query.data?.pausedAll ?? null);
  const entries = preview?.entries ?? query.data?.entries ?? [];
  const startsIn = useSecondsLeft(state?.state === "starting" ? state.policy?.effectiveAt : null);
  const busy = enable.isPending || disable.isPending || pause.isPending || resume.isPending || pauseAll.isPending || resumeAll.isPending;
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
  const off = !state || state.state === "off";
  if (off && !choosing) return null;
  return (
    <div className="boat-auto-ship space-y-2 rounded-lg border border-[color:var(--project-input-border)] px-3 py-2.5" data-state={off ? "asking" : state!.state}>
      {off ? (
        <>
          <p className="text-[13px] font-medium leading-[18px] text-[color:var(--boat-heading)]">{AUTO_DELIVERY_LABEL}</p>
          <p className="text-xs leading-[17px] text-[color:var(--project-secondary)]">
            {project.name}'s {lands} without asking you each time, once a separate review task approves the exact commits and the checks pass on them. A failure still reaches you. Discards, paid starts, Frontier at max and the largest sandboxes stay yours, and branch rules and required reviews still apply.
          </p>
          <div className="flex flex-wrap gap-2">
            <Button type="button" size="sm" className={cn(ACTION, "bg-primary px-3 text-primary-foreground dark:text-primary-foreground")} disabled={busy} onClick={() => void run(() => enable.mutate({ projectId: project.id }))}>
              Turn on auto-ship
            </Button>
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
                  ? pausedAll
                    ? "Paused: all auto-ships are paused"
                    : "Auto-ship is paused"
                  : `Auto-ship is on: ${lands} after independent review`}
            </p>
            {state!.state === "starting" ? (
              <Button type="button" size="sm" variant="outline" className={ACTION} disabled={busy} onClick={() => void run(() => disable.mutate({ projectId: project.id }), "Auto-ship cancelled")}>
                Cancel
              </Button>
            ) : state!.state === "paused" && !pausedAll ? (
              <Button type="button" size="sm" variant="outline" className={ACTION} disabled={busy} onClick={() => void run(() => resume.mutate({ projectId: project.id }))}>
                Resume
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
          {state!.policy?.source === "chat" && state!.policy.quote && (
            <p className="text-xs leading-4 text-[color:var(--project-secondary)]">You asked for it in the orchestrator chat: “{state!.policy.quote}”</p>
          )}
          {state!.held.map((held) => (
            <HeldShip key={held.taskId} title={held.title} until={held.until} />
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
        <p className="min-w-0 flex-1 text-xs leading-4 text-muted-foreground">
          {pausedAll ? "Every project's auto-ship is paused." : "Stops every project's automatic ships at once, including one in its hold."}
        </p>
        {pausedAll ? (
          <Button type="button" size="sm" variant="outline" className={ACTION} disabled={busy} onClick={() => void run(() => resumeAll.mutate({}))}>
            Resume all
          </Button>
        ) : (
          <Button type="button" size="sm" variant="outline" className={ACTION} disabled={busy} onClick={() => void run(() => pauseAll.mutate({}), "All auto-ships paused")}>
            Pause all auto-ships
          </Button>
        )}
      </div>
    </div>
  );
}

function HeldShip({ title, until }: { title: string; until: string }) {
  const left = useSecondsLeft(until);
  return <p className="text-xs leading-4 text-[color:var(--project-cost)]">Shipping in {left} s: {title}. Pause stops it.</p>;
}
