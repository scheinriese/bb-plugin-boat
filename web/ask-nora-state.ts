import { useSyncExternalStore } from "react";

let open = false;
let returnFocus: HTMLElement | null = null;
const listeners = new Set<() => void>();
export function openAskNora() {
  if (open) return;
  returnFocus =
    document.activeElement instanceof HTMLElement
      ? document.activeElement
      : null;
  open = true;
  listeners.forEach((listener) => listener());
}
export function closeAskNora() {
  open = false;
  listeners.forEach((listener) => listener());
}
export function restoreAskNoraFocus() {
  if (returnFocus?.isConnected) returnFocus.focus();
  returnFocus = null;
}
export function useAskNoraOpen() {
  return useSyncExternalStore(
    (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    () => open,
    () => false,
  );
}
