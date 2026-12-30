import { renderToStaticMarkup } from "react-dom/server";
import { TeamToday } from "../../web/team";
import { setTeamClock } from "../../web/team-asks-logic";
import type { TeamState } from "../../contract-team";
import {
  mutations,
  navigations,
  setTeamAsksFixture,
  setTeamMutations,
} from "./team-asks-sdk";
import { pressable } from "./team-button";
import { toasts } from "./team-toast";

/** Today as the Team page draws it, with every mutation recorded and answered by `reply`. */
export function renderToday(
  state: TeamState,
  now: number,
  reply: (method: string, input: unknown) => unknown,
) {
  pressable.clear();
  navigations.length = 0;
  toasts.length = 0;
  setTeamMutations(reply);
  setTeamAsksFixture(state, "");
  setTeamClock(() => now);
  return renderToStaticMarkup(<TeamToday state={state} />);
}
/** The labels of every enabled button with a click handler. */
export const labels = () => [...pressable.keys()];
/** How many enabled buttons have this text. */
export const count = (label: string) => pressable.get(label)?.length ?? 0;
/** Press the `index`th button with this text and let its handler settle. */
export async function press(label: string, index = 0) {
  const handler = pressable.get(label)?.[index];
  if (!handler) throw new Error(`No button "${label}" #${index}`);
  handler();
  // setImmediate: a test may mock setTimeout to skip Undo's 4 seconds.
  for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r));
}
export { mutations, navigations };
export { noraDraft, setNoraDraft, setNoraOnScreen, taps } from "./team-asks-sdk";
export { toasts } from "./team-toast";
