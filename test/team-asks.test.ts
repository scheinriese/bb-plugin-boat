// The Team ask surfaces beside a chat's composer: the production registration
// in app.tsx, then the tray and strip rendered from the actual components with
// fictional data (HANDOFF §3.4–3.9, §6).
import assert from "node:assert/strict";
import { after, test } from "node:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { build } from "esbuild";
import { memoryStore } from "./fakes.ts";
import { TeamEngine } from "../src/team/engine.ts";
import { replayDay } from "./fixtures/team-day.ts";
import { tapAnswer, tapConfirm } from "./owner-tap.ts";
import type { Ask, TeamState } from "../contract-team.ts";
import {
  askWorkDone,
  clearAllAsks,
  clearAllQuestion,
  confirmButtonLabel,
  askerAvatar,
  askFullText,
  askMeta,
  compareAsks,
  designedFace,
  nextLineText,
  trayModel,
  unblocksText,
} from "../web/team-asks-logic.ts";
import { nativeAskText, nativeOption } from "../src/team/native-ask.ts";
import { finishedAsks, type TaskWorkFacts } from "../src/team/finished-asks.ts";
import { collectYourMove } from "../src/team/your-move.ts";
import { trayCleanupKey, trayFolded, trayFoldKey } from "../web/team-asks-logic.ts";

const temporary = mkdtempSync(join(process.cwd(), ".team-asks-"));
after(() => rmSync(temporary, { recursive: true, force: true }));
const shim = resolve("test/fixtures/team-asks-sdk.tsx");
await build({
  entryPoints: ["test/fixtures/team-asks-render.tsx"],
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
      },
    },
  ],
});
const render = (await import(
  pathToFileURL(join(temporary, "render.mjs")).href
)) as {
  registrations(): { path: string; args: unknown[] }[];
  renderRegistered(
    component: unknown,
    state: TeamState | undefined,
    threadId: string,
    now: number,
    fold?: Record<string, string> | null,
  ): string;
  renderTray(state: TeamState, now: number, fold?: Record<string, string> | null): string;
  renderStrip(state: TeamState, threadId: string, now: number): string;
  navigations: string[];
};

const at = (hhmm: string) => Date.parse(`2026-11-26T${hhmm}:00Z`);
function day(until: string) {
  let now = new Date("2026-11-26T08:00:00Z");
  const engine = new TeamEngine(
    memoryStore().team,
    () => {},
    () => now,
  );
  const replay = replayDay(
    engine,
    (value) => {
      now = new Date(value);
    },
    until,
  );
  return { engine, replay, state: engine.state(), setNow: (v: string) => (now = new Date(v)) };
}
/** A Team with `count` open asks from members who aren't in the design cast. */
/** `count` asks, each due an hour after the last; `due: false` gives none a due time. */
function withAsks(count: number, title = (i: number) => `Check item ${i + 1}`, due = true) {
  let now = new Date("2026-11-26T09:00:00Z");
  const engine = new TeamEngine(
    memoryStore().team,
    () => {},
    () => now,
  );
  const chief = engine.home(engine.enable(), "home-chief");
  const lead = engine.syncLead({
    threadId: "home-api-lead",
    projectId: "api",
    bbProjectId: "proj_api",
    projectName: "API",
  });
  for (let i = 0; i < count; i++)
    engine.createAsk({
      memberId: i % 2 ? chief.id : lead.id,
      threadId: i === 0 ? "task-chat" : null,
      verb: "Approve",
      title: title(i),
      unblocks: i === 1 ? "Continuing the project work" : "Checking the release",
      due: due
        ? new Date(Date.parse("2026-11-26T10:00:00Z") + i * 3_600_000)
            .toISOString()
            .replace(".000Z", "Z")
        : null,
      options: [
        { id: "approve", label: "Approve", effect: "Approve it", tier: "contained" },
      ],
      secondary: "Deny",
    });
  return engine.state();
}
const rows = (html: string) =>
  (html.match(/<article class="team-ask"/g) ?? []).length;
const once = (html: string, needle: string) =>
  html.split(needle).length - 1;

test("app.tsx registers the asks once, as a bare composer banner, never as a context segment or card section", () => {
  const calls = render.registrations();
  const team = calls.filter((c) =>
    JSON.stringify(c.args, (_k, v) => (typeof v === "function" ? v.name : v)).includes("team-asks"),
  );
  assert.deepEqual(
    team.map((c) => c.path),
    ["composer.customize"],
    "one registration for the Team asks",
  );
  const [registration] = team[0].args as [
    { id: string; scopes: string[]; banners: { id: string; chrome: string; component: { name: string } }[] },
  ];
  assert.deepEqual(registration.scopes, ["thread"]);
  assert.equal(registration.banners.length, 1);
  assert.equal(registration.banners[0].chrome, "bare");
  assert.equal(registration.banners[0].component.name, "TeamComposerAsks");
  for (const slot of [
    "slots.experimental_threadContextSegment",
    "slots.experimental_threadContextCardSection",
    "slots.experimental_threadContextCardRow",
  ])
    for (const call of calls.filter((c) => c.path === slot)) {
      const reg = call.args[0] as Record<string, unknown>;
      const names = Object.values(reg)
        .filter((v): v is { name: string } => typeof v === "function")
        .map((v) => v.name);
      assert.ok(
        !names.some((n) => /^Team/.test(n)),
        `${slot} ${String(reg.id)} mounts no Team ask list`,
      );
    }
});

test("the registered banner gives each chat one role: the tray for the chief, the strip where an ask blocks, nothing elsewhere", () => {
  const calls = render.registrations();
  const banner = (
    calls.find((c) => c.path === "composer.customize" && (c.args[0] as { id: string }).id === "team-asks")!
      .args[0] as { banners: { component: unknown }[] }
  ).banners[0].component;
  const { state } = day("09:00");
  const now = at("09:00");
  const chief = render.renderRegistered(banner, state, "home-nora", now);
  assert.equal(once(chief, 'class="boat-ui team-ask-tray"'), 1, "one tray");
  assert.equal(once(chief, "team-ask-strip"), 0, "no strip in the chief's home");
  assert.match(chief, /Waiting on you/);
  assert.match(chief, /most urgent first/);
  assert.doesNotMatch(chief, /ask tray|Your move/, "no 'Nora's ask tray' heading");
  assert.doesNotMatch(chief, /team-count|>\d+<\/strong>/, "no count in the tray");

  const k1Thread = state.asks.find((a) => a.title === "Restart the staging API")!.threadId!;
  const blocked = render.renderRegistered(banner, state, k1Thread, now);
  assert.equal(once(blocked, "team-ask-strip"), 1);
  assert.equal(once(blocked, "team-ask-tray"), 0, "a blocked chat never mounts the global list");
  assert.match(blocked, /needs you/);
  assert.match(blocked, /Restart the staging API/);
  assert.doesNotMatch(blocked, /Pick a pricing page layout/, "only this chat's ask");

  assert.equal(render.renderRegistered(banner, state, "unrelated-chat", now), "");
  assert.equal(render.renderRegistered(banner, { ...state, enabled: false }, "home-nora", now), "");
  assert.equal(render.renderRegistered(banner, undefined, "home-nora", now), "");
  assert.equal(render.renderRegistered(banner, state, "", now), "", "new-thread composers get nothing");
});

test("the tray shows 0, 1, 3 or many asks as designed: hidden, one row, three rows, three and Show all", () => {
  const now = at("09:00");
  assert.equal(render.renderTray(withAsks(0), now), "", "empty: hidden");
  const one = render.renderTray(withAsks(1), now);
  assert.equal(rows(one), 1);
  assert.doesNotMatch(one, /Show all/);
  const three = render.renderTray(withAsks(3), now);
  assert.equal(rows(three), 3);
  assert.doesNotMatch(three, /Show all/);
  const many = render.renderTray(withAsks(24, undefined, false), now);
  assert.equal(rows(many), 3, "20 or more: the first 3");
  assert.equal(once(many, ">Show all · 21 more</button>"), 1);
  assert.doesNotMatch(many, /Check item 4\b/, "the fourth ask waits in Today");
  // Due asks are never left for Show all: all 24 are due, so all 24 show, soonest first.
  const due = render.renderTray(withAsks(24), now);
  assert.equal(rows(due), 24);
  assert.doesNotMatch(due, /Show all/);
});

test("tray order: overdue first, then soonest due, then Confirm before Contained, then oldest", () => {
  const { state } = day("14:30");
  const now = at("14:30");
  const model = trayModel(state, now)!;
  assert.deepEqual(
    model.rows.map((a) => a.title),
    [
      "Review and merge the checkout fix",
      "Review the Docs 2.4 release notes",
      "Enter the new jobs database key",
    ],
    "the 14:30 tray from the example day",
  );
  const overdue = trayModel(state, at("16:30"))!;
  assert.equal(overdue.rows[0].title, "Review and merge the checkout fix");
  const html = render.renderTray(state, at("16:30"));
  assert.match(html, /data-overdue="">\s*·\s*overdue/);
  const sorted = [...state.asks].sort(compareAsks(now));
  assert.ok(sorted.length > 0);
});

test("the tray starts folded to one line, and keeps each chat's fold", () => {
  const state = withAsks(5, undefined, false);
  // Nothing stored for the chief's chat: folded, a count and nothing else.
  const html = render.renderTray(state, at("09:00"), {});
  assert.equal(rows(html), 0);
  assert.match(html, /<button type="button" class="team-tray-toggle" aria-expanded="false"/, "the line itself unfolds it");
  assert.match(html, /5 things could use you/);
  assert.match(html, /aria-label="Waiting on you"/);
  assert.doesNotMatch(html, /Show all|team-actions/);
  // Opened in this chat: the rows, at most three, and the fold is kept per chat.
  const open = render.renderTray(state, at("09:00"), { "boat.team.trayFolded:home-chief": "0" });
  assert.equal(rows(open), 3);
  assert.match(open, /aria-expanded="true"/);
  assert.match(open, /5 things could use you<\/span><span class="team-tray-hint">· most urgent first/);
  const elsewhere = render.renderTray(state, at("09:00"), { "boat.team.trayFolded:another-chat": "0" });
  assert.equal(rows(elsewhere), 0, "another chat's fold isn't this one's");
  assert.equal(render.renderTray(state, at("09:00"), { "boat.team.trayFolded:home-chief": "1" }).match(/team-ask"/g), null);
  // One thing: singular.
  assert.match(render.renderTray(withAsks(1), at("09:00"), {}), /1 thing could use you/);
});

test("Fold, Show all and the row buttons show a focus ring for keyboard focus only, never after a click", () => {
  const css = readFileSync("web/team-asks.css", "utf8");
  assert.match(
    css,
    /\.team-ask-tray :is\(button, a, summary\):focus:not\(:focus-visible\),\n\.team-ask-strip :is\(button, a, summary\):focus:not\(:focus-visible\) \{\n  outline: none;\n\}/,
    "a mouse click leaves no outline",
  );
  assert.match(
    css,
    /\.team-ask-tray :is\(button, a, summary\):focus-visible,\n\.team-ask-strip :is\(button, a, summary\):focus-visible \{\n  outline: 2px solid var\(--ring, #7aa7ff\);\n  outline-offset: 2px;\n\}/,
    "the keyboard ring matches the task panel and Ship form",
  );
  assert.match(
    css,
    /\.team-ask-tray \.team-send-cancel:focus-visible,\n\.team-ask-strip \.team-send-cancel:focus-visible \{\n  outline-color: var\(--tt-link\);\n  outline-offset: 3px;\n\}/,
    "a held send's Cancel keeps its own link-coloured ring inside the tray",
  );
  assert.match(css, /\.team-ask-tray :is\(\.team-tray-all, \.team-next, \.team-tray-toggle\):focus-visible \{\n  outline-offset: -2px;\n\}/, "the full-width line keeps its ring inside the tray");
  const html = render.renderTray(withAsks(4), at("09:00"));
  assert.match(html, /<button type="button" class="team-tray-toggle" aria-expanded="true"/, "the fold stays a real, focusable button");
});

test("each row wears its asker's own face, a specific meta line and the full title", () => {
  const long = "Approve the migration of every customer invoice to the new ledger format";
  const state = withAsks(2, (i) => (i === 0 ? long : "Second check"));
  const html = render.renderTray(state, at("09:00"));
  assert.ok(html.includes(long), "a long title is never cut in the markup");
  const leadRow = html.split('<article class="team-ask"')[1];
  assert.match(leadRow, /class="team-avatar" data-face="project"/, "a project lead without a designed glyph wears the project box, not a letter");
  assert.doesNotMatch(leadRow, /data-face="nora"|team-avatar-initials/, "and never Nora's face");
  assert.match(leadRow, /API lead · unblocks checking the release/);
  assert.doesNotMatch(html, /unblocks Continuing the project work|unblocks continuing the project work/);
  const strip = render.renderStrip(state, "task-chat", at("09:00"));
  assert.match(strip, new RegExp(`title="${long} · API lead · due 10:00"`), "the strip keeps the full title on hover");

  const { state: dayState } = day("09:00");
  const members = Object.fromEntries(dayState.members.map((m) => [m.name, m]));
  assert.equal(designedFace(members.Nora), "nora");
  assert.equal(designedFace(members.Iris), "iris");
  assert.equal(designedFace(members["Web app lead"]), "web");
  assert.equal(designedFace({ ...members.Iris, name: "Irises" }), null, "no partial-name faces");
  assert.equal(designedFace({ ...members["Web app lead"], name: "Storefront lead" }), "web", "a renamed lead keeps its project's glyph");
  assert.equal(designedFace({ ...members["Web app lead"], orchestratorProjectId: "shop", name: "Webshop lead" }), "project");
  assert.equal(designedFace({ ...members.Nora, name: "Mia" }), "nora", "the chief keeps the chief's face when renamed");
  const k1 = dayState.asks.find((a) => a.title === "Restart the staging API")!;
  assert.equal(askMeta(k1, members["Web app lead"]), "Web app lead · unblocks checking the checkout fix on staging");
  assert.equal(unblocksText({ ...k1, unblocks: "Continuing this tree of work" }), null);
  assert.equal(unblocksText({ ...k1, unblocks: "PR review on staging" }), "PR review on staging");
  assert.equal(unblocksText({ ...k1, unblocks: "Scout's job search" }), "Scout's job search", "names keep their capital");
  assert.equal(unblocksText({ ...k1, unblocks: "Shipping the checkout fix" }), "shipping the checkout fix");
});

/** A renamed Web app lead asking about a stale sandbox, adopted the way the mirror adopts it. */
function withNativeDecision(context: string | null = null) {
  let now = new Date("2026-11-26T09:00:00Z");
  const engine = new TeamEngine(
    memoryStore().team,
    () => {},
    () => now,
  );
  engine.home(engine.enable(), "home-chief");
  const lead = engine.saveMember(
    engine.syncLead({
      threadId: "home-web-app-lead",
      projectId: "web",
      bbProjectId: "proj_web",
      projectName: "Web app",
    }),
    { name: "Web app project lead" },
  );
  const task =
    "Fix the checkout total rounding and check every pricing layout on staging";
  const question = `"${task}" hasn't shipped, and boat deletes its stopped sandbox in about 4 days. Ship it, or let it go?`;
  const ask = engine.createAsk({
    memberId: lead.id,
    threadId: "task-chat",
    verb: "Decide",
    ...nativeAskText({ question, context, shortLabel: null }),
    options: ["Ship it", "Let it go"].map((label, i) => ({
      id: String(i),
      ...nativeOption(question, label),
      tier: "confirm",
    })),
    secondary: "Not now",
    confirmLabel: "Apply this project decision",
    legacyDecisionId: "d_stale",
  });
  return { state: engine.state(), ask, lead, task, question };
}
/** React's attribute escaping. */
const attr = (text: string) =>
  text
    .replaceAll("&", "&amp;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#x27;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");

test("an adopted decision's row: a concise title on one line, its full question on hover and as the label", () => {
  const context = "Checking the checkout fix on staging before the sandbox expires.";
  const { state, ask, task, question } = withNativeDecision(context);
  const html = render.renderTray(state, at("09:00"));
  assert.ok(
    html.includes(`<span class="team-ask-title">Ship: ${task}</span>`),
    "the title is the concise form",
  );
  assert.ok(!html.includes("hasn'</"), "never the observed mid-word cut");
  const full = `${question}\n\n${context}`;
  assert.equal(askFullText(ask), full);
  assert.ok(html.includes(`<h3 title="${attr(full)}">`), "the full question is the tooltip");
  assert.ok(html.includes(`aria-label="${attr(full)}"`), "and the accessible label");
  assert.match(
    html,
    />Web app project lead · checking the checkout fix on staging before the sandbox expires</,
    "a specific 12/16 meta line from the decision's context",
  );
  assert.doesNotMatch(html, /unblocks Continuing|unblocks continuing|Continuing the project work/);
  const bare = withNativeDecision();
  assert.equal(
    askMeta(bare.ask, bare.lead),
    "Web app project lead · boat deletes its stopped sandbox in about 4 days",
    "without a context line, the stale sandbox's own deadline",
  );
  const strip = render.renderStrip(state, "task-chat", at("09:00"));
  assert.ok(strip.includes(`aria-label="Needs you: ${attr(full)}"`), "the strip keeps the full question too");
  assert.ok(strip.includes(`title="${attr(full)} · Web app project lead"`));
  // Asks Team writes itself keep their title as the full text.
  const own = withAsks(1).asks[0];
  assert.equal(askFullText(own), own.title);

  const css = readFileSync("web/team-asks.css", "utf8");
  const rule = (selector: string) => {
    const start = css.indexOf(`${selector} {`);
    assert.ok(start >= 0, selector);
    return css.slice(start, css.indexOf("}", start));
  };
  assert.match(rule(".team-ask-tray .team-ask h3"), /white-space: nowrap;/);
  assert.match(rule(".team-ask-tray .team-ask h3"), /width: 0;\s*min-width: 100%;/, "a long title never widens a narrow pane");
  assert.match(rule(".team-ask-tray .team-ask-heading p"), /width: 0;\s*min-width: 100%;/);
  assert.doesNotMatch(rule(".team-ask-tray .team-ask h3"), /overflow-wrap: anywhere/);
  assert.match(rule(".team-ask-tray .team-ask-title"), /overflow: hidden;\s*text-overflow: ellipsis;/, "one line, CSS ellipsis");
  assert.match(rule(".team-ask-tray .team-ask h3 .team-due"), /flex-shrink: 0;/, "the due part always shows");
  assert.match(rule(".team-ask-tray .team-ask-heading p"), /white-space: nowrap;\s*overflow: hidden;\s*text-overflow: ellipsis;/);
  for (const file of ["web/team.tsx", "web/team-asks-logic.ts", "src/team/mirror.ts"])
    assert.doesNotMatch(
      readFileSync(file, "utf8"),
      /(title|question)(\.trim\(\))?\.slice\(0, ?80\)/,
      `${file} never cuts a title by characters`,
    );
});

test("every asker wears their own face: the chief, a member, a lead and an unknown asker", () => {
  const { state: dayState } = day("09:00");
  const members = Object.fromEntries(dayState.members.map((m) => [m.name, m]));
  assert.deepEqual(askerAvatar(members.Nora), { kind: "face", face: "nora" });
  assert.deepEqual(askerAvatar({ ...members.Nora, name: "Mia" }), { kind: "face", face: "nora" }, "the chief, renamed");
  assert.deepEqual(askerAvatar(members.Iris), { kind: "face", face: "iris" });
  assert.deepEqual(askerAvatar(members.Developer), { kind: "face", face: "developer" });
  assert.deepEqual(
    askerAvatar({ ...members.Iris, name: "Researcher", avatar: { initials: "R", color: "teal" } }),
    { kind: "initials", initials: "R", color: "#2E7E78" },
    "a member without a designed face wears their own member avatar",
  );
  assert.equal(
    askerAvatar({ ...members.Iris, name: "Nora" }).kind,
    "initials",
    "a member named like the chief never gets the chief's face",
  );
  assert.deepEqual(askerAvatar(members["Web app lead"]), { kind: "face", face: "web" });
  assert.deepEqual(askerAvatar(members["Docs lead"]), { kind: "face", face: "docs" });
  assert.deepEqual(
    askerAvatar({ ...members["Docs lead"], name: "Handbook lead" }),
    { kind: "face", face: "docs" },
    "a renamed lead keeps its project glyph",
  );
  assert.deepEqual(
    askerAvatar({ ...members["Docs lead"], orchestratorProjectId: "harbor", name: "Harbor lead" }),
    { kind: "face", face: "project" },
    "a lead of any other project wears the project box",
  );
  assert.deepEqual(askerAvatar(undefined), { kind: "unknown" });

  const { state, lead } = withNativeDecision();
  const tray = render.renderTray(state, at("09:00"));
  assert.match(tray, /class="team-avatar" data-face="web" aria-hidden="true"><img/, "the renamed Web app lead's globe box");
  // An asker Team no longer knows (archived, or a damaged record): a neutral disc.
  const unknown = render.renderTray(
    { ...state, members: state.members.filter((m) => m.id !== lead.id) },
    at("09:00"),
  );
  assert.match(unknown, /team-avatar-initials" data-face="unknown" aria-hidden="true"><\/span>/);
  assert.doesNotMatch(unknown, /data-face="nora"/, "never Nora's face for someone else");
  assert.match(unknown, />Team · boat deletes its stopped sandbox in about 4 days</);
});

test("a receipt stays 10 s in place while the other rows remain answerable, followed by the Next line's real count", () => {
  const { state } = day("11:15");
  const now = at("11:15") + 3000;
  const html = render.renderTray(state, now);
  assert.match(html, /data-state="answered"/);
  assert.match(html, /Pick a pricing page layout/);
  assert.match(html, /Tapped in bb/, "where the answer came from, in plain words");
  assert.doesNotMatch(html, /unverified/i);
  const open = html.split('<article class="team-ask"').filter((r) => r.includes('data-state="open"'));
  assert.ok(open.length >= 1, "other asks keep their rows");
  for (const row of open) assert.match(row, /<button/, "and their buttons");
  assert.match(html, /Next:<\/span><span class="team-next-title">Review and merge the checkout fix<\/span><span class="team-next-more">· then 1 more/);
  const later = render.renderTray(state, at("11:15") + 10_500);
  assert.doesNotMatch(later, /data-state="answered"/, "the receipt collapses after 10 s");
  assert.doesNotMatch(later, /Next:/);
  assert.equal(nextLineText({ ask: state.asks[0], then: 0 }), "");
  assert.equal(nextLineText({ ask: state.asks[0], then: 1 }), "then 1 more");
  assert.equal(nextLineText({ ask: state.asks[0], then: 2 }), "then 2 more", "§6.4: the real count");
});

test("held sends count down with a real Cancel for the full hold, then keep the sent receipt for 10 s", () => {
  const { state: replayed } = day("13:10");
  const send = replayed.asks.find((a) => a.title.startsWith("Book the car service"))!;
  const makeState = (patch: Partial<typeof send>) => ({ ...replayed,
    asks: replayed.asks.map((a) => a.id === send.id ? { ...a, ...patch } : a) });
  const held = makeState({ after: { ...send.after, ranAt: null,
    heldUntil: "2026-11-26T13:10:30.000Z" } });
  for (const [elapsed, seconds] of [[0, 30], [12_000, 18], [29_001, 1], [30_000, 0]]) {
    const now = at("13:10") + elapsed;
    for (const html of [render.renderTray(held, now), render.renderStrip(held, send.threadId!, now)]) {
      assert.match(html, new RegExp(`Sending in ${seconds} s`));
      assert.match(html, /class="team-link team-send-cancel"[^>]*>Cancel</);
      assert.doesNotMatch(html, /Wasn&#x27;t me\? Pause and revoke/);
    }
    if (elapsed >= 10_000) assert.match(render.renderTray(held, now), /team-tray-held/);
  }
  const sentAt = at("13:11");
  const sent = makeState({ after: { ...send.after, heldUntil: null,
    ranAt: new Date(sentAt).toISOString() } });
  for (const elapsed of [0, 9_999]) {
    const html = render.renderTray(sent, sentAt + elapsed);
    assert.match(html, /sent 13:11 · can&#x27;t be unsent/);
    assert.match(html, /Confirmed in bb/, "the send was confirmed in bb");
    assert.doesNotMatch(html, /unverified/i);
    assert.doesNotMatch(html, /team-send-cancel/);
    assert.match(html, /data-state="open"/, "other rows stay interactive");
  }
  assert.doesNotMatch(render.renderTray(sent, sentAt + 10_000), /Book the car service/);
  assert.doesNotMatch(render.renderStrip(sent, send.threadId!, sentAt + 10_000), /sent 13:11/);
});

test("a held send outside the three tray rows keeps Cancel from the first second", () => {
  const state = withAsks(4);
  const original = state.asks[3];
  const held = {
    ...original,
    state: "answered" as const,
    answer: { option: "approve", text: "Send the update", at: "2026-11-26T09:00:00Z",
      surface: "tray", provenance: "owner tap" as const, consent: null },
    after: { ...original.after, heldUntil: "2026-11-26T09:00:30Z", revocable: true },
  };
  state.asks[3] = held;
  for (const elapsed of [0, 9_999, 10_000, 29_999]) {
    const now = at("09:00") + elapsed;
    assert.ok(!trayModel(state, now)!.rows.some((row) => row.id === held.id));
    const html = render.renderTray(state, now);
    assert.equal(rows(html), 3, "the earlier-due asks keep their rows");
    assert.equal(once(html, 'class="team-link team-send-cancel"'), 1,
      "the held send has one reachable Cancel throughout the hold");
    assert.match(html, /team-tray-held/);
  }
  // Its hover text is the full wording, as on every other row.
  state.asks[3] = { ...held, legacyDecisionId: "d_held", context: "The whole question, word for word?" };
  assert.match(render.renderTray(state, at("09:00")),
    /class="team-tray-held-title" title="The whole question, word for word\?">/);
  state.asks[3] = held;
  // When the receipt is in the visible rows, its own Cancel is sufficient.
  held.due = "2026-11-26T09:30:00Z";
  const visible = render.renderTray(state, at("09:00"));
  assert.equal(once(visible, 'class="team-link team-send-cancel"'), 1);
  assert.doesNotMatch(visible, /class="team-tray-held"/);
});

test("strip: one 36 px row with the ask's verbs as small buttons; confirming opens in place", () => {
  const { state } = day("09:00");
  const k1 = state.asks.find((a) => a.title === "Restart the staging API")!;
  const html = render.renderStrip(state, k1.threadId!, at("09:00"));
  assert.equal(once(html, 'class="team-strip-row"'), 1);
  assert.match(html, /class="team-actions" data-size="small"/);
  assert.match(html, /data-kind="primary"[^>]*>Approve</);
  assert.match(html, /Web app lead · due 09:30/);
  const confirming = {
    ...state,
    asks: state.asks.map((a) => (a.id === k1.id ? { ...a, state: "confirming" as const, answer: { option: "primary", text: "", at: "2026-11-26T09:00:00.000Z", surface: "strip", provenance: "owner tap" as const, consent: null } } : a)),
  };
  const confirm = render.renderStrip(confirming, k1.threadId!, at("09:00"));
  assert.match(confirm, /team-confirm/);
  assert.match(confirm, /Cancel/);
  assert.doesNotMatch(confirm, /unverified/i, "no unverified-tap label");
});

test("an older approval without a consent record shows one step, Confirm again in bb, in the tray and the strip", () => {
  let now = new Date("2026-11-26T09:00:00Z");
  const engine = new TeamEngine(memoryStore().team, () => {}, () => now);
  engine.home(engine.enable(), "home-chief");
  const lead = engine.syncLead({ threadId: "home-api-lead", projectId: "api", bbProjectId: "proj_api", projectName: "API" });
  const ask = engine.createAsk({
    memberId: lead.id,
    verb: "Approve",
    title: "Ship the rate limiter",
    unblocks: "Shipping the rate limiter",
    secondary: "Deny",
    options: [{ id: "approve", label: "Approve", effect: "Push to main", tier: "confirm" }],
    scope: { actionClass: "ship", targets: ["t_1a2b3c4d"], members: [lead.id], uses: 1, expiresAt: "2026-11-30T09:00:00Z" },
    confirmLabel: "Ship to main",
  });
  const chosen = tapAnswer(engine, { askId: ask.id, revision: ask.revision, option: "approve" }).ask;
  tapConfirm(engine, chosen.id, chosen.revision, engine.openConfirm(chosen.id, chosen.revision).confirmToken);
  // As an older version stored it: no consent record on the grant, no label.
  const grant = engine.store.list("grant")[0];
  engine.store.put("grant", { ...grant, consent: null }, grant.revision);
  const answered = engine.store.get("ask", ask.id);
  engine.store.put("ask", { ...answered, answer: { ...answered.answer!, provenance: "unverified tap", surface: "tool", consent: null } }, answered.revision);
  now = new Date("2026-11-26T11:00:00Z");
  const state = engine.state();
  for (const html of [render.renderTray(state, now.getTime()), render.renderStrip(state, "home-api-lead", now.getTime())]) {
    assert.equal(once(html, ">Confirm again in bb</button>"), 1, "one plain step, long after the receipt");
    assert.match(html, /Ship the rate limiter/);
    assert.doesNotMatch(html, /unverified/i);
  }
  // With its consent record, the same receipt has no step.
  engine.store.put("grant", { ...engine.store.list("grant")[0], consent: grant.consent }, engine.store.list("grant")[0].revision);
  assert.doesNotMatch(render.renderStrip(engine.state(), "home-api-lead", Date.parse("2026-11-26T09:00:05Z")), /Confirm again in bb/);
});

test("an older held send without a consent record shows Confirm again in bb, never a countdown", () => {
  const { state: replayed } = day("13:10");
  const send = replayed.asks.find((a) => a.title.startsWith("Book the car service"))!;
  const grant = replayed.grants.find((g) => g.askId === send.id)!;
  assert.ok(grant.consent, "the fixture's send was confirmed in bb");
  // As an older version stored it: held, with no consent record on its grant.
  const older = { ...replayed,
    asks: replayed.asks.map((a) => a.id === send.id ? { ...a,
      answer: { ...a.answer!, provenance: "unverified tap" as const, surface: "tool", consent: null },
      after: { ...a.after, ranAt: null, heldUntil: "2026-11-26T13:10:30.000Z" } } : a),
    grants: replayed.grants.map((g) => g.id === grant.id ? { ...g, status: "active" as const, consent: null } : g) };
  for (const elapsed of [0, 12_000, 30_000]) {
    const now = at("13:10") + elapsed;
    for (const html of [render.renderTray(older, now), render.renderStrip(older, send.threadId!, now)]) {
      assert.equal(once(html, ">Confirm again in bb</button>"), 1, "one step instead");
      assert.doesNotMatch(html, /Sending in/, "team_grant_use refuses it, so it never counts down");
      assert.doesNotMatch(html, /team-send-cancel|team-tray-held/);
    }
    assert.deepEqual(trayModel(older, now)!.held, []);
  }
});

test("a ship confirm shows the plugin-read facts, and waits for them before it can confirm", () => {
  const engine = new TeamEngine(memoryStore().team, () => {}, () => new Date("2026-11-26T09:00:00Z"));
  engine.home(engine.enable(), "home-chief");
  const lead = engine.syncLead({ threadId: "home-api-lead", projectId: "api", bbProjectId: "proj_api", projectName: "API" });
  const ask = engine.createAsk({
    memberId: lead.id, verb: "Approve", title: "Ship the rate limiter", unblocks: "Shipping the rate limiter", secondary: "Deny",
    options: [{ id: "approve", label: "Approve", effect: "Push to main", tier: "confirm" }],
    scope: { actionClass: "ship", targets: ["t_1a2b3c4d"], members: [lead.id], uses: 1, expiresAt: "2026-11-30T09:00:00Z" },
    confirmLabel: "Ship to main",
  });
  const chosen = tapAnswer(engine, { askId: ask.id, revision: ask.revision, option: "approve" }).ask;
  const now = Date.parse("2026-11-26T09:00:00Z");
  const reading = render.renderStrip(engine.state(), "home-api-lead", now);
  assert.match(reading, /Reading the task&#x27;s commits…/);
  assert.match(reading, /<button[^>]*disabled=""[^>]*>Ship to main</, "no confirm before the facts");
  engine.recordWork(chosen.id, chosen.revision, [{ taskId: "t_1a2b3c4d", title: "Rate limiter for the public API", baseBranch: "main", source: "sandbox", readAt: "2026-11-26T09:00:00Z",
    repos: [{ path: "/home/user/work/api", head: "a".repeat(40), base: "c".repeat(40), branch: "boat/rate-limiter", commits: 3 }] }]);
  const html = render.renderStrip(engine.state(), "home-api-lead", now);
  assert.match(html, /<span class="team-ship-title">Rate limiter for the public API<\/span> · 3 commits onto main · head <code>aaaaaaa<\/code>/);
  assert.match(html, /Ships exactly this head\. A new commit needs a new ask\./);
});

test("an approved ship that failed after using its approval says why on its receipt", () => {
  let now = new Date("2026-11-26T09:00:00Z");
  const engine = new TeamEngine(memoryStore().team, () => {}, () => now);
  engine.home(engine.enable(), "home-chief");
  const lead = engine.syncLead({ threadId: "home-api-lead", projectId: "api", bbProjectId: "proj_api", projectName: "API" });
  const ask = engine.createAsk({
    memberId: lead.id, verb: "Approve", title: "Ship the rate limiter", unblocks: "Shipping the rate limiter", secondary: "Deny",
    options: [{ id: "approve", label: "Approve", effect: "Push to main", tier: "confirm" }],
    scope: { actionClass: "ship", targets: ["t_1a2b3c4d"], members: [lead.id], uses: 1, expiresAt: "2026-11-30T09:00:00Z" },
    confirmLabel: "Ship to main",
  });
  const chosen = tapAnswer(engine, { askId: ask.id, revision: ask.revision, option: "approve" }).ask;
  tapConfirm(engine, chosen.id, chosen.revision, engine.openConfirm(chosen.id, chosen.revision).confirmToken);
  assert.throws(() => engine.effectFailed(ask.id, lead.id, "nothing spent yet"), /spent its grant's use/);
  now = new Date("2026-11-26T10:00:00Z");
  const grant = engine.store.list("grant")[0];
  engine.useGrant(grant.id, lead.id, "ship", "t_1a2b3c4d");
  engine.effectFailed(ask.id, lead.id, "its commits conflict with the latest main");
  const html = render.renderStrip(engine.state(), "home-api-lead", now.getTime() + 2_000);
  assert.match(html, /failed 10:00: its commits conflict with the latest main · the approval&#x27;s use was spent; ask again/);
  assert.doesNotMatch(html, /waiting to run/);
  assert.match(html, /class="team-receipt team-receipt-row" data-failed=""/, "a warning, not a check mark");
});

test("a held ship and a held merge count down with Cancel, in their own words", () => {
  let now = new Date("2026-11-26T09:00:00Z");
  const engine = new TeamEngine(memoryStore().team, () => {}, () => now);
  engine.home(engine.enable(), "home-chief");
  const lead = engine.syncLead({ threadId: "home-api-lead", projectId: "api", bbProjectId: "proj_api", projectName: "API" });
  const ship = engine.createAsk({
    memberId: lead.id, verb: "Approve", title: "Ship the rate limiter", unblocks: "Shipping the rate limiter", secondary: "Deny",
    options: [{ id: "approve", label: "Approve", effect: "Push to main", tier: "confirm" }],
    scope: { actionClass: "ship", targets: ["t_1a2b3c4d"], members: [lead.id], uses: 1, expiresAt: "2026-11-30T09:00:00Z" },
    confirmLabel: "Ship to main",
  });
  const chosen = tapAnswer(engine, { askId: ship.id, revision: ship.revision, option: "approve" }).ask;
  tapConfirm(engine, chosen.id, chosen.revision, engine.openConfirm(chosen.id, chosen.revision).confirmToken);
  const merge = engine.createAsk({
    memberId: lead.id, taskId: "t_pr", threadId: "home-api-lead", verb: "Review", title: "Review and merge the checkout fix", unblocks: "Merging it", secondary: "Not now",
    options: [{ id: "merge", label: "Merge", effect: "Merge the pull request", tier: "confirm" }],
  });
  tapAnswer(engine, { askId: merge.id, revision: merge.revision, option: "merge" });
  now = new Date("2026-11-26T10:00:00Z");
  engine.holdEffect(ship.id);
  engine.holdEffect(merge.id);
  const at = now.getTime() + 12_000;
  for (const html of [render.renderTray(engine.state(), at), render.renderStrip(engine.state(), "home-api-lead", at)]) {
    assert.match(html, /Shipping in 18 s/);
    assert.match(html, /Merging in 18 s/);
    assert.doesNotMatch(html, /Sending in/);
    assert.ok((html.match(/team-send-cancel/g) ?? []).length >= 2, "each has its Cancel");
    assert.doesNotMatch(html, /Open merge confirmation/, "a held merge shows its countdown, not the confirm");
  }
});

test("no surface shows the words unverified tap", () => {
  for (const file of ["web/team.tsx", "web/team-asks-logic.ts", "lib/team-copy.ts", "contract-consent.ts"])
    assert.doesNotMatch(readFileSync(file, "utf8"), /unverified tap|recorded as unverified/i, file);
});

test("tray and strip redlines match the handoff tokens in dark and light", () => {
  const css = readFileSync("web/team-asks.css", "utf8");
  const block = (selector: string) => {
    const start = css.indexOf(`${selector} {`);
    assert.ok(start >= 0, selector);
    return css.slice(start, css.indexOf("}", start));
  };
  const dark = block(".dark .team-page,\n.dark .team-ask-tray,\n.dark .team-ask-strip");
  for (const [token, hex] of [
    ["surface", "#181818"], ["border", "#313131"], ["hairline", "#242424"], ["ink", "#ededed"],
    ["meta", "#8a8a8a"], ["amber", "#f0b135"], ["green", "#5bd08a"], ["link", "#7aa2e0"],
    ["button-border", "#333333"], ["primary", "#e6e6e6"],
  ])
    assert.match(dark, new RegExp(`--tt-${token}: ${hex};`), `dark ${token}`);
  const light = block(".team-page,\n.team-ask-tray,\n.team-ask-strip");
  for (const [token, hex] of [
    ["surface", "#f9f9f9"], ["border", "#dfdfdf"], ["hairline", "#e9e9e9"], ["meta", "#707070"],
    ["amber", "#b45309"], ["button-border", "#8f8f8f"],
  ])
    assert.match(light, new RegExp(`--tt-${token}: ${hex};`), `light ${token}`);
  assert.match(css, /\n\.team-ask-tray,\n\.team-ask-strip \{\n  width: 100%;\n  max-width: 720px;/);
  assert.match(block(".team-ask-tray"), /border-radius: 10px;/);
  assert.match(block(".team-ask-tray .team-tray-toggle"), /gap: 8px;\s*width: 100%;\s*padding: 10px 14px;/);
  assert.match(block(".team-ask-tray .team-ask"), /padding: 12px 14px;/);
  assert.match(block(".team-ask-tray .team-ask-heading"), /gap: 10px;/);
  assert.match(block(".team-ask-tray .team-ask h3"), /font-size: 13px;\s*line-height: 18px;\s*font-weight: 500;/);
  assert.match(css, /padding: 5px 12px;\s*border-radius: 6px;/);
  assert.match(block(".team-strip-box"), /border-radius: 8px;/);
  assert.match(block(".team-strip-row"), /gap: 10px;\s*min-height: 34px;\s*padding: 0 6px 0 12px;/);
  assert.match(css, /@media \(max-width: 560px\)[\s\S]*\.team-strip-row \{\s*flex-wrap: wrap;/, "narrow panes wrap the strip instead of pushing buttons off-screen");
  assert.match(block(".team-ask-tray"), /max-height: 50vh;\s*max-height: 50dvh;/, "half the chat pane at most, keyboard open or not");
  assert.doesNotMatch(css, /@media \(max-width: 560px\)[\s\S]*\.team-ask-tray \.team-tray-rows \{/, "no nested scroll box on a phone: the tray itself is bounded");
});

/**
 * The chief's chat with `cleanup` "Ship or let go" warnings (housekeeping,
 * no due time) and one ask due tonight. Fictional names only.
 */
function withCleanup(cleanup: number) {
  const now = new Date("2026-11-26T09:00:00Z");
  const engine = new TeamEngine(memoryStore().team, () => {}, () => now);
  engine.home(engine.enable(), "home-chief");
  const lead = engine.syncLead({ threadId: "home-web", projectId: "web", bbProjectId: "proj_web", projectName: "Web app" });
  const options = [
    { id: "0", label: "Ship it", effect: "Ship it", tier: "confirm" as const },
    { id: "1", label: "Let it go", effect: "Let it go", tier: "confirm" as const },
  ];
  for (let i = 0; i < cleanup; i++) {
    const warning = `"Prototype ${i + 1}" hasn't shipped, and boat deletes its stopped sandbox in about 3 days. Ship it, or let it go?`;
    engine.createAsk({
      memberId: lead.id, threadId: "home-web", verb: "Decide", title: `Ship or let go: Prototype ${i + 1}`,
      unblocks: "Keeping the sandbox", context: warning, options, secondary: "Not now", legacyDecisionId: `d_retention_${i}`,
    });
  }
  engine.createAsk({
    memberId: lead.id, threadId: "home-web", verb: "Approve", title: "Ship the checkout fix tonight",
    unblocks: "Shipping the checkout fix", due: "2026-11-26T20:00:00Z",
    options: [{ id: "approve", label: "Approve", effect: "Approve it", tier: "contained" }], secondary: "Deny",
  });
  const base = { members: engine.store.list("member"), asks: engine.store.list("ask"), assignments: engine.store.list("assignment") };
  return engine.state(false, collectYourMove(base));
}

test("a long Cleanup group scrolls inside the tray: half the pane at most, a sticky heading, the due ask pinned on top", () => {
  const state = withCleanup(20);
  const model = trayModel(state, at("09:00"))!;
  assert.equal(model.cleanup.length, 20);
  assert.deepEqual(model.pinned.map((a) => a.title), ["Ship the checkout fix tonight"]);
  // Every chat opened (the tray and its Cleanup): 20 cards expanded.
  const html = render.renderTray(state, at("09:00"));
  assert.equal(rows(html), 21);
  const pinned = html.indexOf('class="team-tray-rows team-tray-pinned"');
  const scroll = html.indexOf('class="team-tray-rows team-tray-scroll"');
  const due = html.indexOf("Ship the checkout fix tonight");
  // The heading that sticks holds the fold and Clear all (src/team/cleanup.ts).
  const heading = html.indexOf('class="team-tray-cleanup-head team-tray-sticky"');
  assert.ok(pinned > 0 && pinned < due && due < scroll, "the due ask renders in the pinned part, before the scrolling one");
  assert.ok(scroll < heading, "Cleanup's heading is in the scrolling part");
  assert.ok(heading < html.indexOf("Ship or let go: Prototype 1"), "and comes before its cards");
  assert.equal(once(html, "team-tray-sticky"), 1);
  assert.match(html.slice(heading), /^class="team-tray-cleanup-head team-tray-sticky"><button type="button" class="team-tray-all team-tray-fold" aria-expanded="true" aria-controls="[^"]+">/, "a real button that says it's open");
  const pinnedPart = html.slice(pinned, scroll);
  assert.doesNotMatch(pinnedPart, /Ship or let go/, "no Cleanup card is pinned");

  const css = readFileSync("web/team-asks.css", "utf8");
  const block = (selector: string) => {
    const start = css.indexOf(`\n${selector} {`);
    assert.ok(start >= 0, selector);
    return css.slice(start, css.indexOf("}", start));
  };
  const tray = block(".team-ask-tray");
  assert.match(tray, /display: flex;\s*flex-direction: column;\s*max-height: 50vh;\s*max-height: 50dvh;/);
  assert.match(tray, /overflow: hidden;/);
  assert.match(block(".team-ask-tray > .team-tray-scroll"), /flex: 0 1 auto;\s*min-height: 0;\s*overflow-y: auto;/, "the groups scroll inside the tray");
  assert.match(block(".team-ask-tray .team-tray-pinned"), /max-height: 30dvh;\s*overflow-y: auto;/, "many due asks scroll on their own, never pushing the groups out");
  const sticky = block(".team-ask-tray .team-tray-scroll > .team-tray-sticky");
  assert.match(sticky, /position: sticky;\s*top: 0;\s*bottom: 0;/, "the heading stays on screen at the top or bottom edge");
  assert.match(sticky, /background: var\(--tt-surface\);/, "cards scroll under it, not through it");
});

test("Cleanup starts folded in the open tray, and each chat keeps its own fold", () => {
  const state = withCleanup(20);
  const open = { [trayFoldKey("home-chief")]: "0" };
  // Nothing stored for Cleanup: folded, only the due ask shows.
  const first = render.renderTray(state, at("09:00"), open);
  assert.equal(rows(first), 1);
  assert.match(first, /class="team-tray-cleanup-head team-tray-sticky"><button type="button" class="team-tray-all team-tray-fold" aria-expanded="false"/);
  assert.match(first, /Ship the checkout fix tonight/);
  // Opened in this chat: kept open there.
  assert.equal(rows(render.renderTray(state, at("09:00"), { ...open, [trayCleanupKey("home-chief")]: "0" })), 21);
  // Folded again: kept folded.
  assert.equal(rows(render.renderTray(state, at("09:00"), { ...open, [trayCleanupKey("home-chief")]: "1" })), 1);
  // Another chat's choice isn't this one's.
  assert.equal(rows(render.renderTray(state, at("09:00"), { ...open, [trayCleanupKey("another-chat")]: "0" })), 1);
  // What's stored reads back as it was written: "1" folded, "0" open, nothing folded.
  assert.equal(trayFolded("1"), true);
  assert.equal(trayFolded("0"), false);
  assert.equal(trayFolded(null), true);
  assert.equal(trayCleanupKey("home-chief"), "boat.team.trayCleanupFolded:home-chief");
});


test("a confirming Team merge hands off from tray and strip without rendering PR facts or a Team confirm button", () => {
  const { state } = day("14:30");
  const merge = state.asks.find((a) => a.title === "Review and merge the checkout fix")!;
  const confirming = { ...state, asks: state.asks.map((a) => a.id === merge.id ? {
    ...a, taskId: "t_checkout", state: "confirming" as const,
    answer: { option: "primary", text: "", at: "2026-11-26T14:30:00Z", surface: "tray", provenance: "owner tap" as const, consent: null },
  } : a) };
  for (const html of [render.renderTray(confirming, at("14:30")), render.renderStrip(confirming, merge.threadId!, at("14:30"))]) {
    assert.match(html, /Open merge confirmation/);
    assert.doesNotMatch(html, /team-merge-checks|Exact commit|Merge PR #|A tap is recorded/);
  }
  const receipt = { ...confirming, asks: confirming.asks.map((a) => a.id === merge.id ? {
    ...a, state: "answered" as const, after: { ...a.after, ranAt: "2026-11-26T14:31:00Z" }, updatedAt: "2026-11-26T14:31:00Z",
  } : a) };
  assert.match(render.renderTray(receipt, at("14:31") + 2000), /merged 14:31 · can&#x27;t be undone/);
  assert.match(render.renderStrip(receipt, merge.threadId!, at("14:31") + 2000), /merged 14:31/);
  assert.doesNotMatch(render.renderStrip(receipt, merge.threadId!, at("14:31") + 11000), /merged 14:31/);
});

/**
 * A calm-tray afternoon (fictional): the web lead's ship ask with its
 * recommendation, an older ship ask for work that already shipped, and an
 * older Decide ask with no recommendation of its own.
 */
function calmTeam() {
  let now = new Date("2026-11-26T09:00:00Z");
  const engine = new TeamEngine(memoryStore().team, () => {}, () => now);
  const chief = engine.home(engine.enable(), "home-chief");
  const lead = engine.saveMember(
    engine.syncLead({ threadId: "home-web", projectId: "web", bbProjectId: "proj_web", projectName: "Web app" }),
    { name: "Web app lead", kind: "project-lead" },
  );
  const scope = (task: string) => ({ actionClass: "ship", targets: [task], members: [lead.id], uses: 1, expiresAt: "2026-11-30T09:00:00Z" });
  const ship = engine.createAsk({
    memberId: lead.id, verb: "Approve", title: "Ship the checkout rounding fix to main", unblocks: "Shipping the checkout fix",
    secondary: "Deny", due: "2026-11-26T11:00:00Z",
    options: [{ id: "approve", label: "Ship to Web app main", effect: "Push the task's commits to main.", tier: "confirm", recommended: true }],
    recommendedBecause: "its review approved it and nothing changed since",
    scope: scope("t_checkout"), confirmLabel: "Ship to Web app main",
  });
  const shipped = engine.createAsk({
    memberId: lead.id, verb: "Approve", title: "Ship the auto-ship check fix to main", unblocks: "Shipping the fix",
    secondary: "Deny", due: "2026-11-26T08:30:00Z",
    options: [{ id: "approve", label: "Ship", effect: "Push the task's commits to main.", tier: "confirm" }],
    scope: scope("t_autoship"),
  });
  // Team assignments for the tasks (an ask that unblocks a finished one is done too).
  const entry = (id: string, task: string, status: "closed" | "running") =>
    engine.store.put("assignment", {
      id, rootId: id, parentId: null, depth: 0, origin: { kind: "user", id: "user", source: "Harbormaster task" },
      requester: lead.id, assignee: lead.id, watchers: [], mode: "work", title: task, brief: task, doneWhen: "",
      dedupeKey: null, wallHours: 72, status, outcome: status === "closed" ? "done" : null, result: null, lastProgress: null,
      taskIds: [task], decisionIds: [], threadId: lead.homeThreadId, continues: 0, turns: 1, maxTurns: 1000, treeTurnLimit: 1000,
      waitUntil: null, deadline: "2026-11-29T09:00:00Z", revision: 0, createdAt: "2026-11-26T08:00:00Z", updatedAt: "2026-11-26T08:50:00Z",
    });
  entry("a_nativeautoship", "t_autoship", "closed");
  entry("a_nativecheckout", "t_checkout", "running");
  const layout = engine.createAsk({
    memberId: lead.id, verb: "Decide", title: "Pick a pricing page layout", unblocks: "Building the pricing page",
    secondary: "Not now", due: "2026-11-26T12:00:00Z",
    options: [
      { id: "cards", label: "Three cards side by side, each with its own monthly and yearly price", effect: "Cards", tier: "contained" },
      { id: "table", label: "One comparison table", effect: "Table", tier: "contained" },
    ],
  });
  // What Harbormaster's own task records say (src/team/finished-asks.ts):
  // the auto-ship check fix shipped at 08:50, after its last turn.
  const facts = (id: string): TaskWorkFacts | null =>
    id === "t_autoship"
      ? { status: "idle", finishedAt: "2026-11-26T08:40:00Z", shippedAt: "2026-11-26T08:50:00Z", mergedAt: null }
      : id === "t_checkout"
        ? { status: "idle", finishedAt: "2026-11-26T08:40:00Z", shippedAt: null, mergedAt: null }
        : null;
  return {
    engine, chief, lead, ship, shipped, layout,
    state: () => engine.state(false, undefined, finishedAsks(engine.store.list("ask"), facts)),
  };
}

test("the recommended option is the one primary button, with Recommended: … because … on the card; nothing is cut", () => {
  const t = calmTeam();
  const html = render.renderTray(t.state(), at("09:00"));
  const card = (title: string) => {
    const start = html.indexOf(`<span class="team-ask-title">${title}</span>`);
    assert.ok(start >= 0, title);
    return html.slice(start, html.indexOf("</article>", start));
  };
  const ship = card("Ship the checkout rounding fix to main");
  assert.match(ship, /<p class="team-recommends">Recommended: Ship to Web app main because its review approved it and nothing changed since<\/p>/);
  assert.match(ship, /data-kind="primary" data-recommended=""[^>]*>Ship to Web app main<span[^>]*data-icon="Lock"/, "primary, whole, with its lock");
  assert.match(ship, /data-kind="secondary"[^>]*>Deny</);
  assert.doesNotMatch(ship, /…|★/, "no ellipsis or star added to any label");
  // A Decide ask without a recommendation favours nothing and shows no line;
  // its long option is whole in the markup (the CSS wraps it).
  const layout = card("Pick a pricing page layout");
  assert.doesNotMatch(layout, /data-kind="primary"|team-recommends/);
  assert.ok(layout.includes(">Three cards side by side, each with its own monthly and yearly price</button>"));
  // The chief records one: it shows as the chief's, and its option is primary.
  t.engine.recommend(t.layout.id, t.chief.id, "table", "the prices compare side by side");
  const recommended = render.renderTray(t.state(), at("09:00"));
  const start = recommended.indexOf('<span class="team-ask-title">Pick a pricing page layout</span>');
  const after = recommended.slice(start, recommended.indexOf("</article>", start));
  assert.match(after, /Recommended by Nora: One comparison table because the prices compare side by side/);
  assert.match(after, /data-kind="primary" data-recommended=""[^>]*>One comparison table</);
  // The strip says the same under its row.
  const strip = render.renderStrip(t.state(), "home-web", at("09:00"));
  assert.match(strip, /class="team-strip-recommends">Recommended: Ship to Web app main because its review approved it/);
});

test("asks whose work is already done leave the tray and the strip; the rest stay, and the count says so", () => {
  const t = calmTeam();
  const state = t.state();
  assert.deepEqual(state.finishedAsks, [t.shipped.id], "from the task's own record");
  assert.equal(askWorkDone(t.shipped, state), true, "its task shipped");
  assert.equal(askWorkDone(t.shipped, { ...state, finishedAsks: [] }), false, "a board entry alone never decides it");
  assert.equal(askWorkDone(t.ship, state), false, "still running");
  assert.equal(askWorkDone(t.layout, state), false, "no task, no assignment");
  const model = trayModel(state, at("09:00"))!;
  assert.deepEqual(model.rows.map((a) => a.title), ["Ship the checkout rounding fix to main", "Pick a pricing page layout"]);
  assert.equal(model.waiting, 2);
  const tray = render.renderTray(state, at("09:00"));
  assert.doesNotMatch(tray, /auto-ship check fix/);
  assert.match(tray, /2 things could use you/);
  assert.doesNotMatch(render.renderStrip(state, "home-web", at("09:00")), /auto-ship check fix/);
  // An ask for an assignment that finished is done too; one that ended
  // partial or blocked may still need the answer.
  const closed = { ...t.layout, assignmentId: "a_nativeautoship" };
  assert.equal(askWorkDone(closed, state), true);
  const partial = { ...state, assignments: state.assignments.map((a) => (a.id === "a_nativeautoship" ? { ...a, outcome: "partial" as const } : a)) };
  assert.equal(askWorkDone(closed, partial), false);
  // A held ship keeps its row (its Cancel), whatever the board says.
  const held = { ...t.shipped, state: "answered" as const, after: { ...t.shipped.after, heldUntil: "2026-11-26T09:00:30Z" } };
  assert.equal(askWorkDone(held, { ...state, grants: [] }), false);
});

test("folded, the tray is one line: the count and the most urgent recommendation", () => {
  const t = calmTeam();
  const html = render.renderTray(t.state(), at("09:00"), {});
  assert.match(
    html,
    /<span class="team-tray-count">2 things could use you<\/span><span class="team-tray-hint" data-clamp="">· Web app lead recommends: Ship to Web app main<\/span>/,
  );
  assert.equal(rows(html), 0);
  // Nothing overdue: a quiet dot. Past a due time: amber.
  assert.match(html, /<span class="team-dot" aria-hidden="true">/);
  assert.match(render.renderTray(t.state(), at("11:30"), {}), /<span class="team-dot" data-overdue="" aria-hidden="true">/);
});

test("a confirm button says the outcome, never Apply this action", () => {
  const t = calmTeam();
  const answered = (ask: Ask, option: string): Ask => ({
    ...ask, state: "confirming", answer: { option, text: "", at: "2026-11-26T09:00:00Z", surface: "tray", provenance: "owner tap", consent: null },
  });
  assert.equal(t.shipped.confirmLabel, "Apply this action", "stored the old way");
  assert.equal(confirmButtonLabel(answered(t.shipped, "approve"), t.lead), "Ship", "the chosen option's words");
  assert.equal(confirmButtonLabel(answered(t.ship, "approve"), t.lead), "Ship to Web app main", "its own words when they say the outcome");
  const decision = { ...answered(t.layout, "table"), confirmLabel: "Apply this project decision", legacyDecisionId: "d_1" };
  assert.equal(confirmButtonLabel(decision, t.lead), "Send “One comparison table” to Web app lead");
  // And on the card: the confirm button reads the same.
  const shown = { ...t.state(), asks: t.state().asks.map((a) => (a.id === t.shipped.id ? answered(a, "approve") : a)) };
  const tray = render.renderTray({ ...shown, assignments: [] }, at("09:00"));
  assert.doesNotMatch(tray, /Apply this action/);
});

test("every ask action shares one rule: a long label wraps and the button stays within its container, on every surface", () => {
  // The rule: Team's ask actions (everything inside .team-actions: the tray,
  // the strip, Today, the ask and confirm page, the board's detail) and
  // Harbormaster's decision buttons (.boat-ask-action). Unlayered, so it wins
  // over the shared Button's nowrap and fixed height.
  const shared = readFileSync("web/boat-ui.css", "utf8");
  const start = shared.indexOf(".boat-ask-action,\n.team-actions button {");
  assert.ok(start >= 0, "one shared rule");
  const rule = shared.slice(start, shared.indexOf("}", start));
  for (const declaration of ["height: auto;", "min-width: 0;", "max-width: 100%;", "white-space: normal;", "overflow-wrap: anywhere;", "text-align: start;"])
    assert.ok(rule.includes(declaration), declaration);
  assert.doesNotMatch(shared.slice(0, start), /@layer/, "unlayered");
  // No surface rule sets them back: no nowrap, ellipsis or fixed height on an ask action.
  for (const file of ["web/team.css", "web/team-asks.css"]) {
    const css = readFileSync(file, "utf8");
    for (const [, selector, body] of css.matchAll(/([^{}]*\.team-actions[^{}]*button[^{}]*)\{([^}]*)\}/g)) {
      assert.doesNotMatch(body, /white-space: nowrap|text-overflow/, `${file}: ${selector.trim()}`);
      assert.doesNotMatch(body, /(^|[^-])height: \d/, `${file}: ${selector.trim()} sets a minimum, never a fixed height`);
    }
  }
  // Harbormaster's own decision buttons ("Go with …") carry the shared class, never a truncating span.
  for (const file of ["web/cards.tsx", "web/today.tsx", "web/homepage.tsx"]) {
    const source = readFileSync(file, "utf8");
    const buttons = [...source.matchAll(/Go with /g)].map((m) => source.slice(source.lastIndexOf("<Button", m.index), m.index));
    assert.ok(buttons.length > 0, file);
    for (const button of buttons) {
      assert.match(button, /boat-ask-action/, `${file}: ${button.slice(0, 80)}`);
      assert.doesNotMatch(button, /truncate/, `${file}: never cut`);
    }
  }
  // The strip's buttons move under the ask when they don't fit beside it.
  const css = readFileSync("web/team-asks.css", "utf8");
  assert.match(css, /\.team-ask-strip \.team-actions \{[^}]*flex-wrap: wrap;[^}]*\}/);
  assert.doesNotMatch(css, /\.team-ask-strip \.team-actions \{[^}]*flex-wrap: nowrap;/);
  // No surface appends "…" to an option's label any more.
  assert.doesNotMatch(readFileSync("web/team.tsx", "utf8"), /endsWith\("…"\)|`\$\{action\.label\}…`/);
});

test("a long label shows whole on the button, the recommendation, the folded line and the confirm", () => {
  const t = calmTeam();
  const outcome =
    "Ship to Storefront checkout and pricing pages for the spring catalogue relaunch release/2027-spring-catalogue-checkout-pricing-and-localisation";
  assert.ok(outcome.length > 120);
  // Stored as the plugin stores it: bounded copies for 0.3.0, the whole label beside them.
  const ask = t.engine.createAsk({
    memberId: t.lead.id, verb: "Approve", title: "Ship the checkout relaunch", unblocks: "Shipping the relaunch",
    secondary: "Deny", due: "2026-11-26T10:00:00Z",
    options: [{ id: "approve", label: outcome, effect: "Push the task's commits.", tier: "confirm", recommended: true }],
    recommendedBecause: "its review approved it",
    scope: { actionClass: "ship", targets: ["t_checkout"], members: [t.lead.id], uses: 1, expiresAt: "2026-11-30T09:00:00Z" },
    confirmLabel: outcome,
  });
  assert.ok(ask.options[0].label.length <= 100 && ask.confirmLabel.length <= 120, "0.3.0's copies");
  assert.equal(ask.options[0].fullLabel, outcome);
  assert.equal(ask.fullConfirmLabel, outcome);
  const tray = render.renderTray(t.state(), at("09:00"));
  const escaped = outcome.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&");
  assert.match(tray, new RegExp(`data-kind="primary" data-recommended=""[^>]*>${escaped}<span[^>]*data-icon="Lock"`), "the recommended button, its whole label, branch included");
  assert.ok(tray.includes(`Recommended: ${outcome} because its review approved it`));
  assert.ok(!tray.includes(ask.options[0].label + "<"), "never the cut copy");
  const folded = render.renderTray(t.state(), at("09:00"), {});
  assert.ok(folded.includes(`<span class="team-tray-hint" data-clamp="">· Web app lead recommends: ${outcome}</span>`), "the whole label, clamped to two lines by CSS");
  assert.ok(
    folded.includes(`title="3 things could use you · Web app lead recommends: ${outcome} because its review approved it (Ship the checkout relaunch)"`),
    "the whole folded line is the toggle's tooltip",
  );
  const css = readFileSync("web/team-asks.css", "utf8");
  const clamp = css.slice(css.indexOf(".team-tray-hint[data-clamp] {"), css.indexOf("}", css.indexOf(".team-tray-hint[data-clamp] {")));
  assert.match(clamp, /-webkit-line-clamp: 2;/);
  assert.match(clamp, /overflow: hidden;/);
  const confirming = { ...t.state(), asks: t.state().asks.map((a) => (a.id === ask.id ? {
    ...a, state: "confirming" as const,
    answer: { option: "approve", text: "", at: "2026-11-26T09:00:00Z", surface: "tray", provenance: "owner tap" as const, consent: null },
  } : a)) };
  assert.equal(confirmButtonLabel(confirming.asks.find((a) => a.id === ask.id)!, t.lead), outcome);
});

test("Cleanup's header has Clear all beside its fold; a card Clear all kept says why, and a running one reads Clearing…", () => {
  let now = new Date("2026-11-26T09:00:00Z");
  const engine = new TeamEngine(memoryStore().team, () => {}, () => now);
  engine.home(engine.enable(), "home-chief");
  const lead = engine.syncLead({ threadId: "home-web", projectId: "web", bbProjectId: "proj_web", projectName: "Web app" });
  // Two adopted "Ship or let go" warnings (housekeeping), and one with a due time (not in Cleanup).
  const warning = (title: string, decision: string, due: string | null = null) => {
    const question = `"${title}" hasn't shipped, and boat deletes its stopped sandbox in about 3 days. Ship it, or let it go?`;
    return engine.createAsk({
      memberId: lead.id, threadId: "home-web", verb: "Decide", title: `Ship or let go: ${title}`, unblocks: "boat deletes its stopped sandbox in about 3 days",
      context: question, due, legacyDecisionId: decision, secondary: "Not now", confirmLabel: "Apply this project decision",
      options: [nativeOption(question, "Ship it"), nativeOption(question, "Let it go")].map((o, i) => ({ ...o, id: String(i), tier: "confirm" as const })),
    });
  };
  const kept = warning("Video pipeline cleanup", "d_1");
  const other = warning("Old docs pass", "d_2");
  warning("Pricing page", "d_3", "2026-11-26T12:00:00Z");
  const base = engine.state();
  const cleanup = trayModel(base, now.getTime())!.cleanup;
  assert.deepEqual(cleanup.map((a) => a.id).sort(), [kept.id, other.id].sort(), "the due one isn't in Cleanup");
  assert.deepEqual(clearAllAsks(cleanup, base).map((a) => a.id).sort(), [kept.id, other.id].sort());
  assert.equal(clearAllQuestion(1), "Let go of 1 old item? Its work is archived first, so nothing is lost.");
  const reason = "Not archived: the push to its archive failed. It was kept.";
  const state: TeamState = { ...base, cleanup: { kept: [{ askId: kept.id, reason, at: "2026-11-26T09:00:00Z" }], busy: [] } };
  // Folded: Clear all is in the header, next to the fold.
  const folded = render.renderTray(state, now.getTime(), { "boat.team.trayFolded:home-chief": "0" });
  assert.match(folded, /<div class="team-tray-cleanup-head team-tray-sticky"><button type="button" class="team-tray-all team-tray-fold" aria-expanded="false"[^>]*>.*?Cleanup<\/button><button type="button" class="team-tray-clear" aria-expanded="false">Clear all<\/button><\/div>/);
  assert.ok(!folded.includes(reason), "the note waits with its card");
  // Open: the kept card says why, under it.
  const open = render.renderTray(state, now.getTime());
  assert.ok(open.includes(`<p class="team-cleanup-kept" role="note">${reason}</p>`));
  assert.equal(once(open, "team-cleanup-kept"), 1, "only the card it kept");
  // While a Clear all runs, its button reads Clearing… and can't start another.
  const busy = render.renderTray({ ...state, cleanup: { kept: [], busy: [kept.id, other.id] } }, now.getTime());
  assert.match(busy, /<button type="button" class="team-tray-clear" disabled="" aria-expanded="false">Clearing…<\/button>/);
  // No card Clear all can take: no button.
  now = new Date("2026-11-26T09:01:00Z");
  const none = engine.state();
  const onlyDue = { ...none, asks: none.asks.filter((a) => a.due) };
  assert.doesNotMatch(render.renderTray(onlyDue, now.getTime()), /team-tray-clear/);
});
