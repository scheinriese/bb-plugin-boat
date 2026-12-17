import { renderToStaticMarkup } from "react-dom/server";
import type { ComponentType } from "react";
import type { PluginAppBuilder, PluginMessageDirectiveProps } from "@get-bb/plugin-sdk/app";
import { registerStartQueueUi } from "../../web/start-queue";
import { setRequest } from "./quota-preview-sdk";
import type { QueuedStartDto } from "../../contract-start-queue";

let Card: ComponentType<PluginMessageDirectiveProps>;
registerStartQueueUi({ slots: { pendingInteraction() {}, messageDirective(value: { component: typeof Card }) { Card = value.component; } }, contentScripts: { register() {} } } as unknown as PluginAppBuilder);
export function renderQueue(reset: boolean, overrides: Partial<QueuedStartDto> = {}) {
  setRequest({ id: "qs_fixture", revision: 1, title: "Header spacing", state: "waiting", threadId: "thr_fixture", parentTaskId: null, taskId: null, createdAt: "2026-12-01T14:15:00Z", updatedAt: "2026-12-01T14:15:00Z", requestedProvider: "claude", resetsAt: reset ? "2027-01-05T00:00:00Z" : null,
    message: reset ? "Waiting for a usage reset. Claude: 100% of the weekly limit used. No sandbox has been created." : "Waiting for confirmed usage. Claude: usage unknown (Anthropic is rate-limiting usage checks; last reading is from 2026-12-01 12:40 UTC, too old). No sandbox has been created.",
    ...overrides,
  });
  return renderToStaticMarkup(<Card {...{ attributes: { id: "qs_fixture" } } as unknown as PluginMessageDirectiveProps}/>);
}
