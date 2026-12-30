// One ask card mounted live (effects run) in the test's DOM, on the
// render-only host: every mutation is recorded and answered by the test.
import { createRoot } from "react-dom/client";
import { act } from "react";
import { AskView } from "../../web/team";
import { setTeamClock } from "../../web/team-asks-logic";
import type { TeamState } from "../../contract-team";
import { mutations, navigations, setTeamAsksFixture, setTeamMutations } from "./team-asks-sdk";

export { act, mutations, navigations };
export { setNoraOnScreen, taps } from "./team-asks-sdk";
type Surface = "today" | "tray" | "strip" | "board" | "confirm-view";
export function mountAsk(
  state: TeamState,
  askId: string,
  reply: (method: string, input: unknown) => unknown,
  surface: Surface = "tray",
) {
  setTeamMutations(reply);
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  const draw = (next: TeamState) => {
    setTeamAsksFixture(next, "");
    setTeamClock(() => Date.parse(next.now));
    act(() => root.render(<AskView ask={next.asks.find((a) => a.id === askId)!} state={next} surface={surface} />));
  };
  draw(state);
  return {
    host,
    /** The Team state refreshed, as after the plugin's invalidation. */
    update: draw,
    dispose() {
      act(() => root.unmount());
      host.remove();
    },
  };
}
