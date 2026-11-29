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
/** Render a registered component the way the host mounts it. */
export function renderRegistered(
  component: () => unknown,
  state: TeamState | undefined,
  threadId: string,
  now: number,
) {
  setTeamAsksFixture(state, threadId);
  setTeamClock(() => now);
  const Component = component as unknown as ComponentType;
  return renderToStaticMarkup(<Component />);
}
export function renderTray(state: TeamState, now: number) {
  setTeamAsksFixture(state, "");
  setTeamClock(() => now);
  return renderToStaticMarkup(<TeamAskTray state={state} />);
}
export function renderStrip(state: TeamState, threadId: string, now: number) {
  setTeamAsksFixture(state, threadId);
  setTeamClock(() => now);
  return renderToStaticMarkup(<TeamAskStrip state={state} threadId={threadId} />);
}
export { navigations };
