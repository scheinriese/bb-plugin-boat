// Interactive fictional fixture only: never calls bb or a cloud provider.
import { createRoot } from "react-dom/client";
import { AskNoraEntry, AskNoraOverlay, registerAskNora } from "../web/ask-nora";
import { openAskNora } from "../web/ask-nora-state";
import { fixture } from "../test/fixtures/ask-nora-sdk";
import { setTeamClock } from "../web/team-asks-logic";
import type { PluginAppBuilder } from "@get-bb/plugin-sdk/app";
const { state, moment } = JSON.parse(
  document.getElementById("team-fixture")!.textContent!,
);
fixture(state);
setTeamClock(() => moment);
const host = document.createElement("div");
document.body.append(host);
registerAskNora({
  slots: { experimental_appOverlay() {} },
  commands: { register() {} },
} as unknown as PluginAppBuilder);
createRoot(host).render(<AskNoraOverlay />);
const entry = document.querySelector(".team-ask-nora-entry");
if (entry) {
  const entryHost = document.createElement("div");
  entry.replaceWith(entryHost);
  createRoot(entryHost).render(<AskNoraEntry state={state} />);
}
document.addEventListener("keydown", (event) => {
  if (
    (event.metaKey || event.ctrlKey) &&
    event.shiftKey &&
    event.key.toLowerCase() === "j"
  ) {
    event.preventDefault();
    openAskNora();
  }
});
openAskNora();
