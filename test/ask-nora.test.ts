import assert from "node:assert/strict";
import { after, test } from "node:test";
import { mkdtempSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { build } from "esbuild";
import { JSDOM } from "jsdom";
import { memoryStore } from "./fakes.ts";
import { TeamEngine } from "../src/team/engine.ts";
import { replayDay } from "./fixtures/team-day.ts";
import { nativeAskText } from "../src/team/native-ask.ts";
import type {
  PluginAppBuilder,
  PluginCommandRegistration,
} from "@get-bb/plugin-sdk/app";

const dom = new JSDOM(
  '<!doctype html><html><body><button id="prior">Prior focus</button></body></html>',
  { url: "http://localhost", pretendToBeVisual: true },
);
for (const key of [
  "window",
  "document",
  "navigator",
  "HTMLElement",
  "HTMLInputElement",
  "Element",
  "Node",
  "NodeFilter",
  "MutationObserver",
  "CustomEvent",
  "Event",
  "KeyboardEvent",
  "FocusEvent",
  "getComputedStyle",
])
  Object.defineProperty(globalThis, key, {
    value: (dom.window as unknown as Record<string, unknown>)[key],
    configurable: true,
  });
Object.assign(globalThis, {
  IS_REACT_ACT_ENVIRONMENT: true,
  requestAnimationFrame: dom.window.requestAnimationFrame.bind(dom.window),
  cancelAnimationFrame: dom.window.cancelAnimationFrame.bind(dom.window),
});
const temporary = mkdtempSync(join(process.cwd(), ".team-asks-"));
after(() => {
  dom.window.close();
  rmSync(temporary, { recursive: true, force: true });
});
const shim = resolve("test/fixtures/ask-nora-sdk.tsx");
await build({
  entryPoints: ["test/fixtures/ask-nora-render.tsx"],
  outfile: join(temporary, "render.mjs"),
  bundle: true,
  jsx: "automatic",
  platform: "node",
  format: "esm",
  packages: "external",
  loader: { ".css": "empty" },
  logLevel: "silent",
  plugins: [
    {
      name: "fixture-host",
      setup(builder) {
        builder.onResolve({ filter: /^@get-bb\/plugin-sdk\/app$/ }, (args) =>
          args.importer.endsWith("team-preview-sdk.tsx")
            ? { path: args.path, external: true }
            : { path: shim },
        );
      },
    },
  ],
});
const ui = (await import(
  pathToFileURL(join(temporary, "render.mjs")).href
)) as typeof import("./fixtures/ask-nora-render");
function state() {
  let now = new Date("2026-11-26T08:00:00Z");
  const engine = new TeamEngine(
    memoryStore().team,
    () => {},
    () => now,
  );
  replayDay(
    engine,
    (at) => {
      now = new Date(at);
    },
    "09:00",
  );
  return engine.state();
}
const tick = async () => {
  await ui.act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 20));
  });
};
const input = () =>
  document.querySelector<HTMLInputElement>(
    'input[aria-label="Ask Nora anything"]',
  )!;
function type(value: string) {
  ui.act(() => {
    Object.getOwnPropertyDescriptor(
      dom.window.HTMLInputElement.prototype,
      "value",
    )!.set!.call(input(), value);
    input().dispatchEvent(new dom.window.Event("input", { bubbles: true }));
  });
}
function open() {
  document.getElementById("prior")!.focus();
  ui.act(() => ui.openAskNora());
}

test("app command registers the rebindable default and degrades without an overlay", () => {
  const commands: PluginCommandRegistration[] = [];
  const app = {
    slots: { experimental_appOverlay() {} },
    commands: {
      register(command: PluginCommandRegistration) {
        commands.push(command);
      },
    },
  } as unknown as PluginAppBuilder;
  ui.registerAskNora(app);
  assert.deepEqual(commands[0].defaultShortcut, {
    key: "j",
    mod: true,
    shift: true,
  });
  assert.equal(commands[0].id, "ask-nora");
  ui.registerAskNora({
    slots: {},
    commands: {
      register() {
        assert.fail("No app overlay");
      },
    },
  } as unknown as PluginAppBuilder);
});
test("open, labelled dialog, initial focus, escape cancel and focus return", async () => {
  const view = ui.mount(state());
  try {
    open();
    await tick();
    assert.equal(
      document.querySelector('[role="dialog"]')?.getAttribute("aria-modal"),
      "true",
    );
    assert.equal(document.activeElement, input());
    ui.act(() => document.getElementById("prior")!.focus());
    assert.equal(
      document.activeElement,
      input(),
      "focus cannot leave the dialog",
    );
    type("A draft");
    ui.act(() =>
      input().dispatchEvent(
        new dom.window.KeyboardEvent("keydown", {
          key: "Escape",
          bubbles: true,
        }),
      ),
    );
    await tick();
    assert.equal(document.querySelector('[role="dialog"]'), null);
    assert.equal(document.activeElement?.id, "prior");
    assert.equal(ui.sends.length, 0);
  } finally {
    view.dispose();
  }
});
test("page entry opens; submit sends trimmed text once, closes and restores focus", async () => {
  const view = ui.mount(state());
  try {
    const entry = document.querySelector<HTMLButtonElement>(
      ".team-ask-nora-entry",
    )!;
    entry.focus();
    ui.act(() => entry.click());
    await tick();
    type("  Please check the release  ");
    await ui.act(async () =>
      input().form!.dispatchEvent(
        new dom.window.Event("submit", { bubbles: true, cancelable: true }),
      ),
    );
    await tick();
    assert.deepEqual(ui.sends, [{ text: "Please check the release" }]);
    assert.equal(document.querySelector('[role="dialog"]'), null);
    assert.equal(document.activeElement, entry);
  } finally {
    view.dispose();
  }
});
test("Team off hides page entry, explains command and prevents sending", async () => {
  const data = { ...state(), enabled: false };
  const view = ui.mount(data);
  try {
    assert.equal(document.querySelector(".team-ask-nora-entry"), null);
    open();
    await tick();
    assert.match(
      document.querySelector('[role="status"]')!.textContent!,
      /Team is off/,
    );
    type("Hello");
    await ui.act(async () =>
      input().form!.dispatchEvent(
        new dom.window.Event("submit", { bubbles: true, cancelable: true }),
      ),
    );
    assert.equal(ui.sends.length, 0);
  } finally {
    view.dispose();
  }
});
test("failed send keeps draft and exposes error; blank sends are ignored", async () => {
  const data = state();
  const view = ui.mount(data);
  try {
    open();
    await tick();
    await ui.act(async () =>
      input().form!.dispatchEvent(
        new dom.window.Event("submit", { bubbles: true, cancelable: true }),
      ),
    );
    assert.equal(ui.sends.length, 0);
    ui.fixture(data, "Home chat offline");
    type("Keep this draft");
    await ui.act(async () =>
      input().form!.dispatchEvent(
        new dom.window.Event("submit", { bubbles: true, cancelable: true }),
      ),
    );
    assert.equal(input().value, "Keep this draft");
    assert.match(
      document.querySelector('[role="alert"]')!.textContent!,
      /Home chat offline/,
    );
  } finally {
    view.dispose();
  }
});
test("all waiting asks are links; Confirm opens existing confirmation and large lists search", async () => {
  const data = state();
  data.asks = Array.from({ length: 21 }, (_, index) => ({
    ...data.asks[index % data.asks.length],
    id: `ask_${index}`,
    title: `Waiting task ${index}`,
    tier: index === 0 ? ("confirm" as const) : ("contained" as const),
    threadId: "task-home",
  }));
  const view = ui.mount(data);
  try {
    open();
    await tick();
    assert.equal(document.querySelectorAll(".team-quick-ask-row").length, 21);
    assert.ok(document.querySelector('[aria-label="Search waiting asks"]'));
    const search = document.querySelector<HTMLInputElement>(
      '[aria-label="Search waiting asks"]',
    )!;
    for (const value of ["Waiting task 20", ""]) {
      ui.act(() => {
        Object.getOwnPropertyDescriptor(
          dom.window.HTMLInputElement.prototype,
          "value",
        )!.set!.call(search, value);
        search.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
      });
      assert.equal(
        document.querySelectorAll(".team-quick-ask-row").length,
        value ? 1 : 21,
      );
    }
    const row = [
      ...document.querySelectorAll<HTMLButtonElement>(".team-quick-ask-row"),
    ].find((r) => r.textContent?.includes("Waiting task 0"))!;
    ui.act(() => row.click());
    await tick();
    assert.deepEqual(ui.navigations, ["panel:ask/ask_0"]);
    assert.equal(ui.sends.length, 0);
  } finally {
    view.dispose();
  }
});

test("an adopted decision shows its concise title and its asker's face, with the full question on hover and in search", async () => {
  const data = state();
  const lead = data.members.find((m) => m.name === "Web app lead")!;
  const question =
    '"Fix the docs search index" hasn\'t shipped, and boat deletes its stopped sandbox in about 4 days. Ship it, or let it go?';
  const text = nativeAskText({ question, context: null, shortLabel: null });
  const base = data.asks.find((a) => a.state === "open")!;
  // Twenty waiting asks bring up the search box.
  data.asks = [
    {
      ...base,
      id: "ask_native",
      memberId: lead.id,
      state: "open" as const,
      due: null,
      legacyDecisionId: "d_native",
      ...text,
    },
    ...Array.from({ length: 19 }, (_, index) => ({
      ...base,
      id: `ask_${index}`,
      title: `Waiting task ${index}`,
      due: null,
    })),
  ];
  const view = ui.mount(data);
  try {
    open();
    await tick();
    const row = () =>
      document.querySelectorAll<HTMLButtonElement>(".team-quick-ask-row");
    assert.equal(row().length, 20);
    const native = () =>
      [...row()].find((r) => r.textContent?.includes("Ship or let go"))!;
    const title = native().querySelector("span[title]")!;
    assert.equal(title.textContent, "Ship or let go: Fix the docs search index");
    assert.equal(title.getAttribute("title"), question, "the full question on hover");
    assert.equal(
      native().querySelector("[data-face]")?.getAttribute("data-face"),
      "web",
      "the lead's own face, never the chief's",
    );
    const search = document.querySelector<HTMLInputElement>(
      '[aria-label="Search waiting asks"]',
    )!;
    for (const [value, count] of [
      ["stopped sandbox", 1],
      ["Ship or let go", 1],
      ["Waiting task 7", 1],
      ["invoice", 0],
    ] as const) {
      ui.act(() => {
        Object.getOwnPropertyDescriptor(
          dom.window.HTMLInputElement.prototype,
          "value",
        )!.set!.call(search, value);
        search.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
      });
      assert.equal(row().length, count, value);
    }
  } finally {
    view.dispose();
  }
});
test("the composer always wears Nora's face, also before Team has a chief record", async () => {
  const data = state();
  const cases: [string, typeof data][] = [
    ["with the chief", data],
    ["before Team is first turned on", { ...data, enabled: false, members: [], asks: [] }],
  ];
  for (const [label, next] of cases) {
    const view = ui.mount(next);
    try {
      open();
      await tick();
      assert.equal(
        document
          .querySelector(".team-quick-ask-composer [data-face]")
          ?.getAttribute("data-face"),
        "nora",
        label,
      );
    } finally {
      view.dispose();
    }
  }
});
test("shortcut hint follows rebinds and disappears when unbound on newer hosts", () => {
  const data = state();
  ui.shortcutBinding({
    label: "Ctrl+Alt+N",
    ariaKeyshortcuts: "Control+Alt+N",
  });
  const view = ui.mount(data);
  try {
    assert.equal(
      document.querySelector(".team-ask-nora-entry kbd")?.textContent,
      "Ctrl+Alt+N",
    );
    ui.shortcutBinding(null);
    view.update(data);
    assert.equal(document.querySelector(".team-ask-nora-entry kbd"), null);
  } finally {
    view.dispose();
    ui.shortcutBinding(undefined);
  }
});
test("page entry remains functional without the app overlay API; empty state is input only", async () => {
  const view = ui.mount({ ...state(), asks: [] }, true);
  try {
    ui.act(() =>
      document
        .querySelector<HTMLButtonElement>(".team-ask-nora-entry")!
        .click(),
    );
    await tick();
    assert.equal(document.activeElement, input());
    assert.equal(document.querySelector(".team-quick-ask-waiting"), null);
    assert.ok(document.querySelector("[role=dialog]"));
  } finally {
    view.dispose();
  }
});
