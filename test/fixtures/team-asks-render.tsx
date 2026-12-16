import type { ComponentType } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import definition from "../../app";
import { TeamAskTray, TeamAskStrip } from "../../web/team";
import { setTeamClock } from "../../web/team-asks-logic";
import type { TeamState } from "../../contract-team";
import { navigations, setTeamAsksFixture } from "./team-asks-sdk";

type Call = { path: string; args: unknown[] };
/** Run the real app.tsx setup against a host that records every registration. */
export function registrations(): Call[] {
  const calls: Call[] = [];
  const recorder = (path: string[]): unknown =>
    new Proxy(function () {}, {
      get: (_target, key) =>
        typeof key === "symbol" ? undefined : recorder([...path, key]),
      apply: (_target, _self, args) => {
        calls.push({ path: path.join("."), args });
        return undefined;
      },
    });
  (definition as unknown as { setup(app: unknown): void }).setup(recorder([]));
  return calls;
}
/**
 * The browser's storage for one render: the tray's fold per chat. `fold`
 * says what each chat has stored ("1" folded, "0" open); a chat with nothing
 * stored gets the default, folded. Without a map every chat was opened.
 */
function withStorage<T>(fold: Record<string, string> | null, run: () => T): T {
  const scope = globalThis as { localStorage?: unknown };
  const previous = Object.getOwnPropertyDescriptor(scope, "localStorage");
  const stored = new Map(Object.entries(fold ?? {}));
  Object.defineProperty(scope, "localStorage", {
    configurable: true,
    value: {
      getItem: (key: string) => (fold ? (stored.get(key) ?? null) : "0"),
      setItem: (key: string, value: string) => stored.set(key, value),
    },
  });
  try {
    return run();
  } finally {
    if (previous) Object.defineProperty(scope, "localStorage", previous);
    else delete scope.localStorage;
  }
}
/** Render a registered component the way the host mounts it. */
export function renderRegistered(
  component: () => unknown,
  state: TeamState | undefined,
  threadId: string,
  now: number,
  fold: Record<string, string> | null = null,
) {
  setTeamAsksFixture(state, threadId);
  setTeamClock(() => now);
  const Component = component as unknown as ComponentType;
  return withStorage(fold, () => renderToStaticMarkup(<Component />));
}
/** The chief's tray; open unless `fold` says what its chats stored. */
export function renderTray(state: TeamState, now: number, fold: Record<string, string> | null = null) {
  setTeamAsksFixture(state, "");
  setTeamClock(() => now);
  return withStorage(fold, () => renderToStaticMarkup(<TeamAskTray state={state} />));
}
export function renderStrip(state: TeamState, threadId: string, now: number) {
  setTeamAsksFixture(state, threadId);
  setTeamClock(() => now);
  return renderToStaticMarkup(<TeamAskStrip state={state} threadId={threadId} />);
}
export { navigations };
