import { createRoot } from "react-dom/client";
import { act } from "react";
import {
  AskNoraEntry,
  AskNoraOverlay,
  registerAskNora,
} from "../../web/ask-nora";
import { closeAskNora, openAskNora } from "../../web/ask-nora-state";
import type { TeamState } from "../../contract-team";
import type { PluginAppBuilder } from "@get-bb/plugin-sdk/app";
import { fixture, sends, navigations, shortcutBinding } from "./ask-nora-sdk";
export {
  fixture,
  sends,
  navigations,
  registerAskNora,
  closeAskNora,
  openAskNora,
  act,
  shortcutBinding,
};
export function mount(state: TeamState, fallback = false) {
  fixture(state);
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  const app = {
    slots: fallback ? {} : { experimental_appOverlay() {} },
    commands: { register() {} },
  } as unknown as PluginAppBuilder;
  registerAskNora(app);
  act(() =>
    root.render(
      <>
        <AskNoraEntry state={state} />
        {!fallback && <AskNoraOverlay />}
      </>,
    ),
  );
  return {
    update(next: TeamState) {
      fixture(next);
      act(() =>
        root.render(
          <>
            <AskNoraEntry state={next} />
            {!fallback && <AskNoraOverlay />}
          </>,
        ),
      );
    },
    dispose() {
      act(() => root.unmount());
      host.remove();
      closeAskNora();
    },
  };
}
