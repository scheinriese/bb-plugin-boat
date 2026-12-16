// A confirm that can't open (a ship's commits couldn't be read, even after
// Harbormaster woke the sandbox) stays the confirm the owner tapped into: it
// says why, once and in plain words, with one button, Try again, instead of
// "Reading the task's commits…" for ever or the unanswered card. A retired
// ask's card says why it closed.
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
import { tapAnswer } from "./owner-tap.ts";
import { RETIRED_REPO_WIDE } from "../src/team/stale-asks.ts";
import { shipReadError } from "../src/team/consent.ts";
import type { Ask, ShipWork, TeamState } from "../contract-team.ts";

const dom = new JSDOM("<!doctype html><html><body></body></html>", { url: "http://localhost", pretendToBeVisual: true });
for (const key of ["window", "document", "navigator", "HTMLElement", "HTMLButtonElement", "Element", "Node", "MutationObserver", "Event", "MouseEvent", "getComputedStyle"])
  Object.defineProperty(globalThis, key, { value: (dom.window as unknown as Record<string, unknown>)[key], configurable: true });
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
const shim = resolve("test/fixtures/team-asks-sdk.tsx");
await build({
  entryPoints: ["test/fixtures/team-confirm-render.tsx"],
  outfile: join(temporary, "render.mjs"),
  bundle: true,
  jsx: "automatic",
  platform: "node",
  format: "esm",
  packages: "external",
  loader: { ".css": "empty", ".svg": "dataurl" },
  logLevel: "silent",
  plugins: [
    {
      name: "render-only-host",
      setup(builder) {
        builder.onResolve({ filter: /^@get-bb\/plugin-sdk\/app$/ }, (args) => (args.importer === shim ? { path: args.path, external: true } : { path: shim }));
      },
    },
  ],
});
const ui = (await import(pathToFileURL(join(temporary, "render.mjs")).href)) as typeof import("./fixtures/team-confirm-render.tsx");

const READ_FAILED = shipReadError("Fix the checkout total rounding", { stopped: true, woke: false });
const WORK: ShipWork[] = [{
  taskId: "t_checkout", title: "Fix the checkout total rounding", baseBranch: "main", source: "sandbox", readAt: "2026-11-26T09:00:00Z",
  repos: [{ path: "/workspace/web", head: "3f9c2e1a7b5d4c6e8f0a1b2c3d4e5f6a7b8c9d0e", base: "9d8c7b6a5f4e3d2c1b0a9f8e7d6c5b4a3f2e1d0c", branch: "boat/checkout-rounding", commits: 3 }],
}];

/** A fictional lead's one-task, one-use ship ask, and a plugin that can or can't read its commits. */
function scene() {
  let now = new Date("2026-11-26T08:00:00Z");
  const engine = new TeamEngine(memoryStore().team, () => {}, () => now);
  replayDay(engine, (at) => { now = new Date(at); }, "09:00");
  const lead = engine.store.list("member").find((m) => m.name === "Web app lead")!;
  const ask = engine.createAsk({
    memberId: lead.id, verb: "Approve", title: "Ship the checkout rounding fix to main", unblocks: "Shipping the checkout fix", secondary: "Deny",
    options: [{ id: "approve", label: "Approve", effect: "Push the task's commits to main. It can't be undone.", tier: "confirm" }],
    scope: { actionClass: "ship", targets: ["t_checkout"], members: [lead.id], uses: 1, expiresAt: "2026-11-30T09:00:00Z" },
    confirmLabel: "Ship to main",
  });
  const plugin = { readable: false };
  /** answerAsk and openAskConfirm as src/team/runtime.ts answers them, with the sandbox read faked. */
  const reply = (method: string, input: unknown) => {
    const { askId, revision, option } = input as { askId: string; revision: number; option?: string };
    if (method === "answerAsk") {
      const result = tapAnswer(engine, { askId, revision, option: option! });
      return plugin.readable ? { ...result, ask: engine.recordWork(askId, result.ask.revision, WORK) } : { ...result, message: READ_FAILED };
    }
    if (method === "openAskConfirm") {
      const current = engine.store.get("ask", askId);
      if (current.revision !== revision || current.state !== "confirming") throw new Error("This ask changed; check it again");
      if (!current.work && !plugin.readable) throw new Error(READ_FAILED);
      const shown = current.work ? current : engine.recordWork(askId, current.revision, WORK);
      return engine.openConfirm(shown.id, shown.revision);
    }
    throw new Error(`Unexpected ${method}`);
  };
  return { engine, ask, plugin, reply, state: (): TeamState => engine.state() };
}
const tick = () => ui.act(async () => { for (let i = 0; i < 5; i++) await new Promise((r) => setTimeout(r, 5)); });
const button = (host: HTMLElement, label: string) =>
  [...host.querySelectorAll("button")].find((b) => b.textContent?.replace("…", "").trim() === label) as HTMLButtonElement | undefined;
const occurrences = (host: HTMLElement, text: string) => host.textContent!.split(text).length - 1;

test("a ship confirm that can't read its commits says why, once, with one button, Try again, and stays the confirm", async () => {
  const s = scene();
  const view = ui.mountAsk(s.state(), s.ask.id, s.reply);
  try {
    // The owner taps Approve…: the plugin can't read the commits.
    await ui.act(async () => button(view.host, "Approve")!.click());
    await tick();
    view.update(s.state());
    await tick();
    const card = view.host.querySelector("article")!;
    assert.equal(card.dataset.state, "confirming", "not back to the unanswered card");
    assert.equal(occurrences(view.host, READ_FAILED), 1, "the reason shows once");
    assert.equal(view.host.querySelector('[role="alert"]')?.textContent, READ_FAILED);
    assert.doesNotMatch(view.host.textContent!, /Reading the task's commits/);
    assert.doesNotMatch(READ_FAILED, /Resume it/, "no homework for the owner");
    assert.equal(button(view.host, "Approve"), undefined);
    // One button: Try again. The confirm that can't go ahead isn't shown; Cancel stays as a quiet way out.
    assert.equal(button(view.host, "Ship to main"), undefined);
    assert.equal(button(view.host, "Try again")?.dataset.kind, "primary");
    assert.deepEqual(
      [...view.host.querySelectorAll(".team-confirm button")].map((b) => [b.textContent, (b as HTMLElement).dataset.kind]),
      [["Try again", "primary"], ["Cancel", "text"]],
    );
    // The sandbox is back: Try again reads the facts and the confirm can go ahead.
    s.plugin.readable = true;
    await ui.act(async () => button(view.host, "Try again")!.click());
    await tick();
    view.update(s.state());
    await tick();
    assert.equal(view.host.querySelector('[role="alert"]'), null);
    assert.equal(button(view.host, "Try again"), undefined);
    assert.match(view.host.textContent!, /Fix the checkout total rounding · 3 commits onto main · head 3f9c2e1/);
    assert.equal(button(view.host, "Ship to main")?.disabled, false);
  } finally {
    view.dispose();
  }
});

test("a confirm whose facts were read opens as before, with no error line", async () => {
  const s = scene();
  s.plugin.readable = true;
  const view = ui.mountAsk(s.state(), s.ask.id, s.reply);
  try {
    await ui.act(async () => button(view.host, "Approve")!.click());
    await tick();
    view.update(s.state());
    await tick();
    assert.equal(view.host.querySelector('[role="alert"]'), null);
    assert.equal(button(view.host, "Try again"), undefined);
    assert.equal(button(view.host, "Ship to main")?.disabled, false);
    assert.deepEqual(ui.mutations.map((m) => m.method), ["answerAsk", "openAskConfirm"]);
  } finally {
    view.dispose();
  }
});

test("a retired ask says why it closed", async () => {
  const s = scene();
  const retired: Ask = s.engine.retire(s.ask.id, s.ask.revision, RETIRED_REPO_WIDE);
  for (const surface of ["confirm-view", "board"] as const) {
    const view = ui.mountAsk(s.state(), retired.id, s.reply, surface);
    try {
      assert.match(view.host.textContent!, new RegExp(RETIRED_REPO_WIDE.replace(/[.']/g, ".")));
      assert.doesNotMatch(view.host.textContent!, /This ask was replaced/);
      assert.equal(view.host.querySelectorAll("button").length, 0, "nothing to tap");
    } finally {
      view.dispose();
    }
  }
});
