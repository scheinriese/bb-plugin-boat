// An ask's buttons route by the ask's kind, never by whether it names a task:
// a ship ask that names its task (taskId) still ships through its own confirm
// (the facts read, the held send), and only a pull request task's Review ask
// opens Harbormaster's Merge form. Mounted live on every ask surface, with
// every mutation recorded and answered as src/team/runtime.ts answers it.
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
import { tapAnswer, tapConfirm } from "./owner-tap.ts";
import { isMergeAsk, isShipScopeAsk, type ShipWork, type TeamState } from "../contract-team.ts";
import { heldVerb, isHeldSend, isShipAsk } from "../web/team-asks-logic.ts";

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

const NO_PR = "This task has no pull request to merge.";
const WORK: ShipWork[] = [{
  taskId: "t_header", title: "Make the header sticky", baseBranch: "main", source: "sandbox", readAt: "2026-11-26T09:00:00Z",
  repos: [{ path: "/workspace/web", head: "3f9c2e1a7b5d4c6e8f0a1b2c3d4e5f6a7b8c9d0e", base: "9d8c7b6a5f4e3d2c1b0a9f8e7d6c5b4a3f2e1d0c", branch: "boat/sticky-header", commits: 2 }],
}];

/**
 * A fictional lead with two asks that both name their task: a ship ask for a
 * task that ships by push (no pull request), and the Review ask Harbormaster
 * raises for a pull request task.
 */
function scene() {
  let now = new Date("2026-11-26T08:00:00Z");
  const engine = new TeamEngine(memoryStore().team, () => {}, () => now);
  replayDay(engine, (at) => { now = new Date(at); }, "09:00");
  const lead = engine.store.list("member").find((m) => m.name === "Web app lead")!;
  const ship = engine.createAsk({
    memberId: lead.id, taskId: "t_header", verb: "Approve", title: "Ship the sticky header", unblocks: "Shipping the sticky header", secondary: "Deny",
    options: [{ id: "approve", label: "Ship to Web app main", effect: "Push the task's commits to main. It can't be undone.", tier: "confirm", recommended: true }],
    scope: { actionClass: "ship", targets: ["t_header"], members: [lead.id], uses: 1, expiresAt: "2026-11-30T09:00:00Z" },
    confirmLabel: "Ship to Web app main",
  });
  const merge = engine.createAsk({
    memberId: lead.id, taskId: "t_checkout", threadId: lead.homeThreadId, verb: "Review", title: "Review and merge the checkout fix", unblocks: "Shipping the finished work", secondary: "Send back",
    options: [{ id: "merge", label: "Merge PR #128 into main", effect: "Merge the pull request into main. It can't be undone.", tier: "confirm", recommended: true }],
    confirmLabel: "Merge the pull request",
  });
  /** The plugin's answers: a push task's ship reads its commits; only the PR task has a pull request to merge. */
  const reply = (method: string, input: unknown) => {
    const value = input as { askId: string; revision: number; option?: string; confirmToken?: string; id?: string };
    if (method === "answerAsk") {
      const result = tapAnswer(engine, { askId: value.askId, revision: value.revision, option: value.option! });
      return isShipScopeAsk(result.ask) && result.ask.state === "confirming"
        ? { ...result, ask: engine.recordWork(value.askId, result.ask.revision, WORK) }
        : result;
    }
    if (method === "openAskConfirm") return engine.openConfirm(value.askId, value.revision);
    if (method === "confirmAsk") return tapConfirm(engine, value.askId, value.revision, value.confirmToken!);
    if (method === "requestMerge") {
      if (value.id !== "t_checkout") throw new Error(NO_PR);
      return { pending: true, requestId: "mr_1", threadId: "checkout-chat", duplicate: false };
    }
    throw new Error(`Unexpected ${method}`);
  };
  return { engine, ship, merge, reply, state: (): TeamState => engine.state() };
}
const tick = () => ui.act(async () => { for (let i = 0; i < 5; i++) await new Promise((r) => setTimeout(r, 5)); });
const button = (host: HTMLElement, label: string) =>
  [...host.querySelectorAll("button")].find((b) => b.textContent?.replace("…", "").trim() === label) as HTMLButtonElement | undefined;
const SURFACES = ["tray", "strip", "today", "confirm-view", "board"] as const;

test("a ship ask is a ship ask with or without a taskId; only a Review ask is a merge ask", () => {
  const s = scene();
  assert.equal(isMergeAsk(s.ship), false);
  assert.equal(isShipAsk(s.ship), true);
  assert.equal(isMergeAsk(s.merge), true);
  assert.equal(isShipAsk(s.merge), false);
  // Held, each counts down in its own words.
  const shipHeld = { ...s.ship, state: "answered" as const, after: { ...s.ship.after, heldUntil: "2026-11-26T09:00:30Z" } };
  const mergeHeld = { ...s.merge, state: "confirming" as const, after: { ...s.merge.after, heldUntil: "2026-11-26T09:00:30Z" } };
  assert.equal(heldVerb(shipHeld), "Shipping");
  assert.equal(heldVerb(mergeHeld), "Merging");
  assert.equal(isHeldSend(shipHeld, []), true);
  assert.equal(isHeldSend(mergeHeld, []), true);
});

for (const surface of SURFACES)
  test(`${surface}: a push task's ship ask that names its task opens the ship confirm and ships; it never opens Merge`, async (t) => {
    const s = scene();
    // The confirm checks its token's expiry against the clock: the fixture's moment.
    t.mock.method(Date, "now", () => Date.parse(s.state().now));
    const view = ui.mountAsk(s.state(), s.ship.id, s.reply, surface);
    try {
      await ui.act(async () => button(view.host, "Ship to Web app main")!.click());
      await tick();
      view.update(s.state());
      await tick();
      const card = view.host.querySelector("article")!;
      assert.equal(card.dataset.state, "confirming");
      // The ship confirm, with the facts Harbormaster read: not the merge hand-off.
      assert.match(view.host.textContent!, /Make the header sticky · 2 commits onto main · head 3f9c2e1/);
      assert.doesNotMatch(view.host.textContent!, /Review the merge in the task chat|Open merge confirmation/);
      assert.doesNotMatch(view.host.textContent!, /no pull request to merge/);
      const confirm = button(view.host, "Ship to Web app main");
      assert.equal(confirm?.disabled, false, "the confirm has its token");
      await ui.act(async () => confirm!.click());
      await tick();
      view.update(s.state());
      await tick();
      assert.deepEqual(ui.mutations.map((m) => m.method), ["answerAsk", "openAskConfirm", "confirmAsk"]);
      // Only the confirm decides something, so only it is proven through
      // Nora's chat; the answer to a confirm-tier option just opens it.
      assert.deepEqual(ui.taps.map((x) => (x.action as { kind: string }).kind), ["confirmAsk"]);
      assert.equal((ui.mutations[2].input as { gesture?: string }).gesture, ui.taps[0].requestId);
      assert.deepEqual(ui.navigations.filter((n) => n.startsWith("thread:")), [], "no merge hand-off");
      const shipped = s.engine.store.get("ask", s.ship.id);
      assert.equal(shipped.state, "answered");
      const [grant] = s.engine.store.list("grant").filter((g) => g.askId === s.ship.id);
      assert.equal(grant?.status, "active", "the lead's ship guard can spend it");
      assert.deepEqual(grant?.work, WORK, "bound to the commits the confirm showed");
      assert.doesNotMatch(view.host.textContent!, /no pull request to merge/);
    } finally {
      view.dispose();
      ui.navigations.length = 0;
    }
  });

for (const surface of SURFACES)
  test(`${surface}: a pull request task's Review ask still opens Merge, never the ask's own confirm`, async () => {
    const s = scene();
    const view = ui.mountAsk(s.state(), s.merge.id, s.reply, surface);
    try {
      await ui.act(async () => button(view.host, "Merge PR #128 into main")!.click());
      await tick();
      view.update(s.state());
      await tick();
      const answered = s.engine.store.get("ask", s.merge.id);
      assert.equal(answered.state, "confirming");
      assert.deepEqual(ui.mutations.map((m) => m.method), ["answerAsk", "requestMerge"]);
      assert.deepEqual(ui.mutations[1].input, {
        id: "t_checkout",
        from: surface === "strip" ? "chat" : "page",
        teamAsk: { id: answered.id, revision: answered.revision },
      });
      assert.deepEqual(ui.navigations, ["thread:checkout-chat"]);
      assert.match(view.host.textContent!, /Review the merge in the task chat/);
      assert.doesNotMatch(view.host.textContent!, /no pull request to merge/);
    } finally {
      view.dispose();
      ui.navigations.length = 0;
    }
  });
