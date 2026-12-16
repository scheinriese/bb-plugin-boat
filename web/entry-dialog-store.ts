// The dialogs that thread actions and the task strip open (Ship, Request
// review, Manage tasks…), drawn by the app overlay in web/entry-points.tsx.
// A module of its own so the task strip (web/thread-surfaces.tsx) can open
// one without importing the entry points.
import type { TaskDto } from "../contract";

export type EntryDialog =
  | {
      kind: "command";
      command: "new-orchestrator" | "resume-sandbox" | "go-needs-me";
      threadId: string | null;
      projectId: string | null;
    }
  | { kind: "ship"; task: TaskDto }
  | { kind: "review"; task: TaskDto }
  | { kind: "coordinate"; threadId: string; bbProjectId: string }
  | { kind: "stop-coordinating"; threadId: string };

/** The open dialog; kept (closed) after closing so it can animate out. */
let dialogState: { dialog: EntryDialog | null; open: boolean } = {
  dialog: null,
  open: false,
};
const dialogListeners = new Set<() => void>();
/** Whether this bb draws the overlay (registerEntryPoints says so); without it nothing could open. */
let overlay = false;

export function setDialogState(next: typeof dialogState) {
  dialogState = next;
  for (const listener of dialogListeners) listener();
}
export function openDialog(dialog: EntryDialog) {
  setDialogState({ dialog, open: true });
}
export function subscribeDialogs(listener: () => void) {
  dialogListeners.add(listener);
  return () => dialogListeners.delete(listener);
}
export function dialogSnapshot() {
  return dialogState;
}
export function setDialogsAvailable(available: boolean) {
  overlay = available;
}
export function dialogsAvailable(): boolean {
  return overlay;
}
