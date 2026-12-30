// Today's Your move from the real components, with every mutation recorded:
// Ship, Merge and answers go through the owner's existing requests, the ask's
// own answer path and the overview's decision answer, and Open only opens a
// page.
import assert from "node:assert/strict";
import { after, mock, test } from "node:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { build } from "esbuild";
import type { TeamState } from "../contract-team.ts";
import { LONG_OPTIONS, yourMoveScene } from "./fixtures/team-your-move.ts";
import { collectYourMove } from "../src/team/your-move.ts";
import { tapAnswer } from "./owner-tap.ts";
import {
  askFullText,
  yourMoveCount,
  yourMoveFullText,
} from "../web/team-asks-logic.ts";

const temporary = mkdtempSync(join(process.cwd(), ".team-your-move-"));
after(() => rmSync(temporary, { recursive: true, force: true }));
const shim = resolve("test/fixtures/team-asks-sdk.tsx");
await build({
  entryPoints: ["test/fixtures/team-your-move-render.tsx"],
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
        builder.onResolve({ filter: /^@get-bb\/plugin-sdk\/app$/ }, (args) =>
          args.importer === shim
            ? { path: args.path, external: true }
            : { path: shim },
        );
        builder.onResolve({ filter: /^@\/components\/ui\/button$/ }, () => ({
          path: resolve("test/fixtures/team-button.tsx"),
        }));
        builder.onResolve({ filter: /^sonner$/ }, () => ({
          path: resolve("test/fixtures/team-toast.ts"),
        }));
      },
    },
  ],
});
const render = (await import(
  pathToFileURL(join(temporary, "render.mjs")).href
)) as {
  renderToday(
    state: TeamState,
    now: number,
    reply: (method: string, input: unknown) => unknown,
  ): string;
  labels(): string[];
  count(label: string): number;
  press(label: string, index?: number): Promise<void>;
  mutations: { method: string; input: { id?: string; askId?: string } }[];
  navigations: string[];
  taps: { requestId: string; action: unknown; sent: { text: string; data: unknown } | null }[];
  setNoraOnScreen(on: boolean): void;
  setNoraDraft(text: string): void;
  noraDraft(): string;
  toasts: { title: unknown; action?: { label: string; onClick: () => void } }[];
};

/** What the plugin answers: Ship and Merge open the task's chat, answers come back. */
function reply(state: TeamState) {
  return (method: string, input: unknown) => {
    const value = input as { id?: string; askId?: string; option?: string };
    if (method === "requestShip" || method === "requestMerge")
      return { threadId: `chat-${value.id}` };
    if (method === "answerAsk") {
      const ask = state.asks.find((a) => a.id === value.askId)!;
      return { message: "Answered", ask: { ...ask, state: "answered" } };
    }
    if (method === "cancelAskConfirm") return {};
    // The lead's chat is gone for one answer: saved, not delivered. The
    // longest option arrives after the decision was withdrawn.
    if (method === "answerDecision") {
      const answer = (input as { answer?: string | null }).answer;
      if (answer === LONG_OPTIONS[2]) return { ok: false, delivered: true, closed: "withdrawn" };
      return { ok: true, delivered: answer !== "Name every plan" };
    }
    throw new Error(`Your move never calls ${method}`);
  };
}
/** Let queued sends and their replies run (setImmediate: setTimeout may be mocked). */
async function settle() {
  for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r));
}
function scene() {
  const s = yourMoveScene();
  const state = s.state();
  const html = render.renderToday(state, s.now(), reply(state));
  return { ...s, state, html };
}

test("Today draws Your move by lead, one line per row, full text in the tooltip and label", () => {
  const { html, state } = scene();
  const leads = [...html.matchAll(/class="team-move-lead"[^>]*><button[^>]*aria-expanded="true"[^>]*>.*?<span>([^<]+)<\/span><\/button>/g)].map((m) => m[1]);
  assert.deepEqual(leads, ["Nora", "Docs lead", "Web app lead"]);
  const rows = html.match(/<article class="team-ask"[^>]*data-move=""/g) ?? [];
  assert.equal(rows.length, state.yourMove.length);
  const escape = (text: string) =>
    text.replaceAll("&", "&amp;").replaceAll("'", "&#x27;").replaceAll('"', "&quot;");
  for (const row of state.yourMove) {
    // An adopted decision's ask and a decision row are labelled with the whole question.
    const ask = state.asks.find((a) => a.id === row.askId);
    const full = ask ? askFullText(ask) : yourMoveFullText(row);
    assert.ok(html.includes(`aria-label="${escape(full)}"`), `${row.title} is labelled`);
    assert.ok(html.includes(`<span class="team-ask-title">${escape(row.title)}</span>`), `${row.title} is one line`);
  }
  // A decision row's tooltip is its whole question, its title the short form.
  const decision = state.yourMove.find((r) => r.kind === "decision")!;
  assert.equal(decision.title, "Pricing headline?");
  assert.ok(html.includes(`title="${escape(decision.detail!)}"`));
  // The detail travels in the tooltip, the meta line says who, where and how long.
  assert.match(html, /title="Update the getting started guide · Ready to ship to main"/);
  assert.match(html, /Docs lead · Docs site · 25 min ago/);
  assert.match(html, /Harbormaster · 5 min ago/);
  // The tile owns the count: no number in the heading.
  assert.match(html, /<h2 id="team-your-move">Your move <small>most urgent first<\/small><\/h2>/);
  // A task in Your move isn't repeated under From before Team.
  assert.ok(!html.includes("From before Team"));
});

test("Ship and Merge call the owner's request, like the overview's buttons; nothing ships or merges from here", async () => {
  const { html } = scene();
  // Each says its outcome in full: no "…" that reads as cut-off text; the lock says it confirms.
  assert.ok(render.labels().includes("Ship to Docs site main"));
  assert.ok(render.labels().includes("Merge PR #126"));
  assert.match(html, /Ship to Docs site main<span[^>]*data-icon="Lock"/);
  assert.doesNotMatch(html, /Ship to[^<]*…|Merge PR #126…/);
  await render.press("Ship to Docs site main");
  await render.press("Merge PR #126");
  assert.deepEqual(render.mutations, [
    { method: "requestShip", input: { id: "t_before_docs", from: "page" } },
    { method: "requestMerge", input: { id: "t_before_checkout", from: "page" } },
  ]);
  // Each opens its task's chat, where the confirmation waits.
  assert.deepEqual(render.navigations, [
    "thread:chat-t_before_docs",
    "thread:chat-t_before_checkout",
  ]);
});

test("asks answer through the ask's own path; Open only opens a page", async () => {
  const { html, state, member } = scene();
  const adopted = state.asks.find((a) => a.legacyDecisionId === "d_docs_index")!;
  // Decide options: the recommended one is the primary button, no star.
  assert.match(html, /<button[^>]*data-kind="primary"[^>]*data-recommended=""[^>]*>Rebuild tonight<\/button>/);
  assert.match(html, /Recommended: Rebuild tonight</, "no reason given: the option alone");
  // An answer that takes effect at once is a tap that decides something: with
  // no Nora's chat on screen it does nothing at all.
  render.setNoraOnScreen(false);
  await render.press("Rebuild tonight");
  assert.deepEqual(render.mutations, [], "no proof, no answer");
  assert.equal(render.taps.length, 1, "the request was opened, never proven");
  assert.equal(render.taps[0].sent, null);
  // With it, the tray's message goes out through Nora's composer with the
  // request's id, the owner's draft comes back, and the answer carries the id.
  render.setNoraOnScreen(true);
  render.setNoraDraft("half a thought");
  await render.press("Rebuild tonight");
  const tap = render.taps[1];
  assert.deepEqual(tap.action, { kind: "answerAsk", askId: adopted.id, revision: adopted.revision, option: "0" });
  assert.deepEqual(tap.sent, { text: `[team · tap] ${tap.requestId} [/team]`, data: { boatGesture: tap.requestId } });
  assert.equal(render.noraDraft(), "half a thought", "the owner's draft is left as it was");
  assert.deepEqual(render.mutations, [
    {
      method: "answerAsk",
      input: {
        askId: adopted.id,
        revision: adopted.revision,
        option: "0",
        text: "",
        surface: "today",
        gesture: tap.requestId,
      },
    },
  ]);
  // A confirm-tier ask keeps its lock and its answer path; its label shows whole.
  const merge = state.asks.find((a) => a.title === "Review and merge the checkout fix")!;
  assert.equal(merge.tier, "confirm");
  await render.press("Merge");
  assert.deepEqual(render.mutations[1], {
    method: "answerAsk",
    input: {
      askId: merge.id,
      revision: merge.revision,
      option: merge.options[0].id,
      text: "",
      surface: "today",
    },
  });
  assert.equal(render.taps.length, 2, "a confirm-tier answer decides nothing yet: no tap to prove");
  // Open: the sign-in page, the expired task's chat, the decision's chat
  // (to answer it in your own words).
  assert.equal(render.count("Open"), 3);
  for (let i = 0; i < 3; i++) await render.press("Open", i);
  assert.deepEqual(render.navigations, [
    "panel:cloud-agents/sign-in",
    "thread:chat-t_docs_links",
    `thread:${member("Web app lead").homeThreadId}`,
  ]);
  assert.equal(render.mutations.length, 2, "Open never mutates");
});

test("a decision row answers with one tap, like the overview's card: queued with Undo, then answerDecision", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { html, state, member } = scene();
  const row = state.yourMove.find((r) => r.decisionId === "d_web_copy")!;
  // Its own options, the recommended one first and primary, then Open; the
  // recommendation and its reason in one line.
  const article = html.slice(html.indexOf('data-kind="decision"'));
  const buttons = [...article.slice(0, article.indexOf("</article>")).matchAll(/<button[^>]*>(.*?)<\/button>/g)]
    .map((m) => m[1].replace(/<[^>]+>/g, ""));
  assert.deepEqual(buttons, ["Short headline", "Name every plan", "Open"]);
  assert.match(article, /<button[^>]*data-kind="primary"[^>]*data-recommended=""[^>]*><span>Short headline<\/span>/);
  assert.match(article, /Recommended: Short headline because it fits on a phone/);
  assert.doesNotMatch(article, /★/);
  // The recommended option accepts the recommendation, after Undo's 4 seconds.
  await render.press("Short headline");
  assert.deepEqual(render.mutations, [], "nothing is sent before Undo runs out");
  assert.deepEqual(render.toasts.map((x) => [x.title, x.action?.label]), [["Answer queued", "Undo"]]);
  t.mock.timers.tick(4000);
  await settle();
  assert.deepEqual(render.mutations, [
    { method: "answerDecision", input: { id: row.decisionId, accept: true, answer: null } },
  ]);
  // The row leaves once it's answered: the result shows as a short toast.
  assert.deepEqual(render.toasts.map((x) => x.title), ["Answer queued", "You chose Short headline"]);
  // Another option is the answer itself.
  render.renderToday(state, Date.parse(state.now), reply(state));
  await render.press("Name every plan");
  t.mock.timers.tick(4000);
  await settle();
  assert.deepEqual(render.mutations, [
    { method: "answerDecision", input: { id: row.decisionId, accept: false, answer: "Name every plan" } },
  ]);
  // An answer saved without a chat to deliver it to says so.
  assert.equal(render.toasts.at(-1)!.title, "Answer saved. The chat is no longer available for delivery.");
  // Open (the third: after sign-in and the expired task) goes to the lead's
  // chat to answer in your own words; it never answers.
  await render.press("Open", 2);
  assert.deepEqual(render.navigations, [`thread:${member("Web app lead").homeThreadId}`]);
  assert.equal(render.mutations.length, 1);
  // Undo in time: nothing is sent.
  render.renderToday(state, Date.parse(state.now), reply(state));
  await render.press("Short headline");
  render.toasts[0].action!.onClick();
  t.mock.timers.tick(4000);
  await settle();
  assert.deepEqual(render.mutations, []);
});

test("long options are never cut: each button shows its whole option and wraps, and answers with it", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const s = yourMoveScene("14:30", { longOptions: true });
  const state = s.state();
  const html = render.renderToday(state, s.now(), reply(state));
  const row = state.yourMove.find((r) => r.decisionId === "d_web_copy")!;
  const [, sixty, long] = LONG_OPTIONS as [string, string, string];
  assert.equal(sixty.length, 60);
  assert.ok(long.length > 60);
  assert.deepEqual(row.options, ["Short headline", sixty, long]);
  const article = html.slice(html.indexOf('data-kind="decision"'));
  const own = article.slice(0, article.indexOf("</article>"));
  // Every option shows whole, however long: a phone wraps it, never cuts it.
  assert.ok(own.includes(`><span>${sixty}</span></button>`));
  assert.ok(own.includes(`><span>${long}</span></button>`));
  assert.doesNotMatch(own, /…<\/span><\/button>/);
  assert.ok(render.labels().includes(long));
  // The tap answers with the whole option.
  await render.press(long);
  t.mock.timers.tick(4000);
  await settle();
  assert.deepEqual(render.mutations, [
    { method: "answerDecision", input: { id: "d_web_copy", accept: false, answer: long } },
  ]);
  // Withdrawn while it was sent: the toast says so, never "You chose".
  assert.equal(render.toasts.at(-1)!.title, "Your answer reached the chat, but the decision was withdrawn in the meantime.");
});

test("rows whose buttons don't fit beside the title put them under it; the CSS lets buttons wrap", () => {
  const { html, state } = scene();
  const below = (label: string) =>
    new RegExp(`<article[^>]*data-actions="below"[^>]*aria-label="${label.replace(/[?.]/g, "\\$&")}`).test(html);
  // A decision's options and a Decide ask (two options and Not now): below.
  assert.ok(below(state.yourMove.find((r) => r.decisionId === "d_web_copy")!.detail!));
  const adopted = state.asks.find((a) => a.legacyDecisionId === "d_docs_index")!;
  assert.ok(below(askFullText(adopted)));
  // One or two buttons beside the title: Ship, Merge, Open, Accept / Send back.
  for (const title of ["Update the getting started guide", "Improve checkout validation", "Sign in to boat.dev", "Review the Docs 2.4 release notes"])
    assert.ok(!below(title), title);
  const css = readFileSync("web/team-asks.css", "utf8");
  const rule = (selector: string) => {
    const at = css.indexOf(`${selector} {`);
    assert.ok(at >= 0, selector);
    return css.slice(at, css.indexOf("}", at));
  };
  // The layout follows the Your move column's own width, not the window's:
  // buttons go under the text unless the column is at least 520 px wide, and
  // even then the text keeps 260 px. No viewport rule moves them.
  assert.match(rule(".team-page .team-move"), /container: team-move \/ inline-size;/);
  assert.match(rule(".team-page .team-ask[data-move]"), /display: grid;[\s\S]*grid-template-columns: minmax\(0, 1fr\);/);
  const at = css.indexOf("@container team-move (min-width: 520px) {");
  assert.ok(at >= 0, "the container query");
  const wide = css.slice(at, css.indexOf("\n}\n", at));
  assert.match(wide, /\.team-page \.team-ask\[data-move\]:not\(\[data-actions="below"\]\) \{\s*grid-template-columns: minmax\(260px, 1fr\) auto;/);
  for (const media of css.match(/@media[^{]*\{[\s\S]*?\n\}/g) ?? [])
    assert.ok(!/\[data-move\]( > |\S* > )\.team-(actions|ask-heading)/.test(media), media);
  // Buttons wrap and stay within the row by the rule every ask action shares.
  const shared = readFileSync("web/boat-ui.css", "utf8");
  const at2 = shared.indexOf(".boat-ask-action,\n.team-actions button {");
  assert.ok(at2 >= 0, "the shared rule");
  const button = shared.slice(at2, shared.indexOf("}", at2));
  for (const declaration of ["white-space: normal", "height: auto", "max-width: 100%", "text-align: start"])
    assert.ok(button.includes(declaration), declaration);
  assert.match(rule(".team-page .team-ask[data-move] .team-actions button"), /min-height: 28px;/);
});

test("a confirming ask in Your move keeps the restated confirmation: Confirm waits for its token, Cancel goes back", async () => {
  const s = yourMoveScene();
  const base = s.state();
  const merge = base.asks.find((a) => a.title === "Review and merge the checkout fix")!;
  const confirming = {
    ...merge,
    state: "confirming" as const,
    answer: {
      option: merge.options[0].id,
      text: "",
      surface: "today",
      at: new Date(s.now()).toISOString(),
      provenance: "unverified tap" as const,
    },
  };
  const state = {
    ...base,
    asks: base.asks.map((a) => (a.id === merge.id ? confirming : a)),
  } as TeamState;
  const html = render.renderToday(state, s.now(), reply(state));
  assert.match(html, /class="team-confirm"/);
  // The effect, restated before the owner confirms.
  assert.ok(html.includes(merge.options[0].effect.split("\n")[0].slice(0, 30)));
  // No token yet: the confirm button is disabled, nothing to press.
  assert.ok(!render.labels().includes(merge.confirmLabel));
  await render.press("Cancel");
  assert.deepEqual(render.mutations, [
    {
      method: "cancelAskConfirm",
      input: { askId: merge.id, revision: merge.revision },
    },
  ]);
});

/** Where a row sits: between which lead headings, and before Answered today. */
function place(html: string, label: string) {
  const at = html.indexOf(`aria-label="${label}"`);
  const answered = html.indexOf("<h2>Answered today</h2>");
  const leads = [...html.matchAll(/class="team-move-lead"[^>]*>.*?<span>([^<]+)<\/span><\/button>/g)]
    .filter((m) => m.index! < at)
    .map((m) => m[1]);
  return { found: at >= 0, inYourMove: at >= 0 && at < answered, group: leads.at(-1), count: html.split(`aria-label="${label}"`).length - 1 };
}

test("an answered ask keeps its place for its receipt, then moves to Answered today; it never counts", () => {
  const s = yourMoveScene();
  const writer = s.engine.store
    .list("ask")
    .find((a) => a.title === "Review the Docs 2.4 release notes")!;
  tapAnswer(s.engine, {
    askId: writer.id,
    revision: writer.revision,
    option: writer.options[0].id,
    text: "",
    surface: "today",
  });
  const items = collectYourMove({ ...s.sources, asks: s.engine.store.list("ask") });
  const state = s.engine.state(false, items);
  assert.ok(!state.yourMove.some((r) => r.askId === writer.id));
  assert.equal(yourMoveCount(state), items.length);
  // Three seconds later: the receipt, in its place at the top with the other
  // finished work waiting for review (before any lead's group), once.
  let html = render.renderToday(state, s.now() + 3000, reply(state));
  let where = place(html, writer.title);
  assert.deepEqual(where, { found: true, inYourMove: true, group: undefined, count: 1 });
  assert.match(html, new RegExp(`aria-label="${writer.title}"[^>]*>.*?Accepted`));
  // After the receipt's ten seconds it's under Answered today only.
  html = render.renderToday(state, s.now() + 11_000, reply(state));
  where = place(html, writer.title);
  assert.equal(where.inYourMove, false);
  assert.equal(where.count, 1);
});

test("a held send keeps its place with its countdown and Cancel; it never counts", () => {
  const s = yourMoveScene("13:10");
  const send = s.replay.asks.K3;
  const held = s.engine.store.get("ask", send.id);
  assert.ok(held.after.heldUntil && !held.after.ranAt, "the fixture's send is held at 13:10");
  const state = s.state();
  assert.ok(!state.yourMove.some((r) => r.askId === send.id));
  const html = render.renderToday(state, s.now() + 2000, reply(state));
  const where = place(html, send.title);
  assert.equal(where.inYourMove, true);
  // It's due, so it keeps its place at the top, before any lead's group.
  assert.ok(send.due, "the fixture's send is due");
  assert.equal(where.group, undefined);
  assert.equal(where.count, 1);
  const row = html.slice(html.indexOf(`aria-label="${send.title}"`));
  assert.match(row.slice(0, row.indexOf("</article>")), /Sending in \d+ s.*class="team-link team-send-cancel"[^>]*>Cancel</);
});

test("Shipped automatically: Undo is the owner's tap (undoAutoShip), and Auto-ship settings opens the project's Delivery", async () => {
  const s = yourMoveScene();
  const state = s.state();
  const shipped = collectYourMove({
    members: state.members,
    asks: [],
    autoShips: [{ id: "as_1", kind: "shipped", projectId: "web", taskId: "t_auto", title: "Sticky header", at: new Date(s.now() - 600_000).toISOString(), baseBranch: "main", head: "a".repeat(40), prUrl: null, reviewTaskId: "t_rev", detail: null, orchestratorThreadId: null }],
  });
  const withShipped = { ...state, yourMove: [...state.yourMove, ...shipped] };
  const html = render.renderToday(withShipped, s.now(), (method) => (method === "undoAutoShip" ? { undoRef: "f".repeat(40) } : {}));
  assert.match(html, /<span class="team-ask-title">Shipped automatically: Sticky header<\/span>/);
  assert.match(html, /data-kind="shipped"/);
  // It doesn't wait on the owner: the count is the other rows'.
  assert.equal(yourMoveCount(withShipped), yourMoveCount(state));
  await render.press("Undo");
  assert.deepEqual(render.mutations, [{ method: "undoAutoShip", input: { entryId: "as_1" } }]);
  await render.press("Auto-ship settings");
  assert.ok(render.navigations.at(-1)?.endsWith("/projects"), render.navigations.join(", "));
});

test("Today folds Cleanup, Older and Recently retired below the rows that need you, each closed until opened", () => {
  const s = yourMoveScene();
  const base = s.state();
  const now = s.now();
  const decision = base.yourMove.find((r) => r.kind === "decision")!;
  const merge = base.asks.find((a) => a.title === "Review and merge the checkout fix")!;
  const state: TeamState = {
    ...base,
    yourMove: [
      ...base.yourMove,
      { ...decision, key: "decision:d_keep", decisionId: "d_keep", title: "Ship or let go: Video pipeline cleanup", housekeeping: true },
      { ...decision, key: "decision:d_old", decisionId: "d_old", title: "Rename the staging bucket?", at: new Date(now - 9 * 86_400_000).toISOString() },
    ],
    asks: [
      ...base.asks,
      { ...merge, id: "k_retired", title: "Review and merge the footer links", state: "retired", closedReason: "PR #7 was merged, so this no longer needs you.", updatedAt: new Date(now - 3_600_000).toISOString() },
    ],
  };
  const html = render.renderToday(state, now, reply(state));
  const folds = [...html.matchAll(/<button[^>]*aria-expanded="(true|false)"[^>]*>.*?<span>([^<]+)<\/span><\/button>/g)].map((m) => [m[2], m[1]]);
  assert.deepEqual(folds.slice(-3), [["Cleanup", "false"], ["Older", "false"], ["Recently retired", "false"]]);
  // Folded: their rows wait behind the header, plain words with no count.
  for (const hidden of ["Ship or let go: Video pipeline cleanup", "Rename the staging bucket?", "Review and merge the footer links"])
    assert.ok(!html.includes(hidden), `${hidden} is folded`);
  // What's due and ready leads, above the lead groups.
  assert.ok(html.indexOf("team-move-first") < html.indexOf('class="team-move-lead"'));
});
