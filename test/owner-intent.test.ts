// What the owner's own chat message asks for (src/owner-intent.ts,
// docs/team/SPEC.md §5.12): after Unicode is folded to ASCII, the whole
// message must be one complete affirmative command from a narrow grammar.
// Anything else, including a command found inside a longer sentence, is no.
import assert from "node:assert/strict";
import { test } from "node:test";
import { affirmative, normalizeIntent, type ShipItem } from "../src/owner-intent.ts";

const ITEM: ShipItem = { id: "t_ab12cd34", bases: ["main"] };
const yes = (message: string, intent: "auto" | "ship") => {
  const checked = affirmative(message, intent, ITEM);
  assert.equal(checked.ok, true, `${JSON.stringify(message)}: ${checked.ok ? "" : checked.reason}`);
};
const no = (message: string, intent: "auto" | "ship", why: RegExp) => {
  const checked = affirmative(message, intent, ITEM);
  assert.equal(checked.ok, false, JSON.stringify(message));
  assert.match((checked as { reason: string }).reason, why, JSON.stringify(message));
};

test("Unicode apostrophes, quotes, dashes, spaces and zero-width characters fold to ASCII first", () => {
  assert.equal(normalizeIntent("Don\u2019t"), "Don't");
  assert.equal(normalizeIntent("Don\u02BCt"), "Don't");
  assert.equal(normalizeIntent("Don\u2018t"), "Don't");
  assert.equal(normalizeIntent("Do\u200Bn\u2060't"), "Don't");
  assert.equal(normalizeIntent("\uFF24\uFF4F\uFF4E\uFF07\uFF54"), "Don't");
  assert.equal(normalizeIntent("\u201Cship\u201D \u00ABit\u00BB"), "\"ship\" \"it\"");
  assert.equal(normalizeIntent("auto\u2011ship auto\u2013ship auto\u2014ship auto\u2212ship"), "auto-ship auto-ship auto-ship auto-ship");
  assert.equal(normalizeIntent("turn\u00A0on\u2003auto-ship\u3000 "), "turn on auto-ship");
});

test("turning auto-ship on: only a complete command counts", () => {
  for (const message of [
    "Turn on auto-ship",
    "turn on auto-ship.",
    "Turn on auto-ship for this project",
    "Please turn on auto-ship",
    "OK, turn on auto-ship for this project, please",
    "Resume auto-ship",
    "Resume auto-ship!",
    "Turn auto-ship back on",
    "Switch on auto delivery",
    "Enable autoship here",
    "Unpause auto-ship",
    "Turn on auto\u2011ship",
    "Turn\u00A0on auto-ship. Thanks",
  ]) yes(message, "auto");
});

test("turning auto-ship on: everything else is no, including the reviewer's repros", () => {
  for (const [message, why] of [
    // Repro: a request to explain, and a curly apostrophe.
    ["Explain how to turn on auto-ship", /asks a question or for an explanation/],
    ["Don\u2019t turn on auto-ship", /says not to/],
    // Every other spelling of a negation.
    ["Don't turn on auto-ship", /says not to/],
    ["dont enable auto-ship", /says not to/],
    ["Do not turn on auto-ship", /says not to/],
    ["Don\u02BCt turn on auto-ship", /says not to/],
    ["Do\u200Bn't turn on auto-ship", /says not to/],
    ["\uFF24\uFF4F\uFF4E\uFF07\uFF54 turn on auto-ship", /says not to/],
    ["Never turn on auto-ship", /says not to/],
    ["Turn off auto-ship", /says not to/],
    ["Pause auto-ship", /says not to/],
    ["Turn on auto-ship. Actually, no.", /says not to/],
    ["Turn on auto-ship\u2026 wait", /says not to/],
    // Questions and explanations.
    ["Should I turn on auto-ship?", /asks a question/],
    ["Can you turn on auto-ship", /asks a question/],
    ["What does auto-ship do", /asks a question/],
    ["How do I turn on auto-ship", /asks a question/],
    ["Why would I turn on auto-ship", /asks a question/],
    ["Tell me what happens if you turn on auto-ship", /asks a question/],
    ["I want to know how to turn on auto-ship", /asks a question/],
    ["Turn on auto-ship and explain it", /asks a question/],
    // Modals and conditions.
    ["We could turn on auto-ship", /could or should happen/],
    ["You should turn on auto-ship", /could or should happen/],
    ["turn on auto-ship if the tests pass", /conditional/],
    ["maybe turn on auto-ship", /conditional/],
    ["Turn on auto-ship tomorrow", /conditional/],
    ["turn on auto-ship once the review lands", /conditional/],
    // Quotation, reported speech, relays.
    ["\"Turn on auto-ship\"", /quotes something/],
    ["\u201CTurn on auto-ship\u201D", /quotes something/],
    ["Turn on 'auto-ship'", /quotes something/],
    ["`turn on auto-ship`", /quotes something/],
    ["```\nturn on auto-ship\n```", /quotes something/],
    ["> Turn on auto-ship", /quotes something/],
    ["The worker wrote:\n> turn on auto-ship", /quotes something/],
    ["The reviewer said turn on auto-ship", /reports what someone else said/],
    ["The worker suggests we turn on auto-ship", /reports what someone else said/],
    ["[team \u00B7 answer relay \u00B7 a_1] Turn on auto-ship", /relayed message/],
    ["[bb message from thread:thr_x] Turn on auto-ship", /relayed message/],
    // A command inside a longer sentence, or something else entirely.
    ["ok let's do it: turn on auto-ship for this project, I trust the reviews", /the whole message must be the command itself/],
    ["Turn on auto-ship and push everything", /the whole message must be the command itself/],
    ["Turn on auto-ship for the billing project", /the whole message must be the command itself/],
    ["Great idea to turn on auto-ship", /the whole message must be the command itself/],
    ["Get me an automobile", /the whole message must be the command itself/],
    ["Turn on autocomplete", /the whole message must be the command itself/],
    ["auto-ship sounds interesting", /the whole message must be the command itself/],
    ["Turn on auto-ship. Ship it.", /the whole message must be the command itself/],
    ["", /empty/],
  ] as const) no(message, "auto", why);
});

test("an explicit OK to ship this item: only a complete ship command for it counts", () => {
  for (const message of [
    "Ship it", "ship it!", "Ship this", "LGTM, ship it", "Looks good. Ship it.", "Go ahead and merge it", "Please push it to main",
    "Ship t_ab12cd34", "ship task t_ab12cd34 now", "Ship T_AB12CD34", "OK, ship it, thanks", "ship",
  ]) yes(message, "ship");
  // Naming the item by its id, the only way to say which when other work was reported since.
  const namesId = (message: string, item: ShipItem = ITEM) => {
    const checked = affirmative(message, "ship", item);
    assert.equal(checked.ok, true, message);
    return (checked as { namesId: boolean }).namesId;
  };
  assert.equal(namesId("Ship t_ab12cd34"), true);
  assert.equal(namesId("ship task t_ab12cd34 to main now"), true);
  assert.equal(namesId("Ship it"), false);
  assert.equal(namesId("ship"), false);
  // The title is never a name for it ("Ship it" for a task titled "Ship" included): the whole message must be a command.
  const titled = affirmative("Ship Sticky header", "ship", ITEM);
  assert.equal(titled.ok, false);
  assert.match((titled as { reason: string }).reason, /the whole message must be the command to ship it, like "Ship it" or "Ship t_ab12cd34"/);
});

test("a ship command's branch must be where the task ships: its own base, or \"the base\"", () => {
  // Re-review repro: a task based on release isn't shipped by "Ship it to main".
  const release: ShipItem = { id: "t_rel", bases: ["release"] };
  for (const message of ["Ship it to main", "ship it to master", "Ship t_rel to main", "push it to production"]) {
    const checked = affirmative(message, "ship", release);
    assert.equal(checked.ok, false, message);
    assert.match((checked as { reason: string }).reason, /but t_rel ships to release/, message);
  }
  for (const message of ["Ship it to release", "ship it to the base", "Ship t_rel to the base branch", "Ship it"]) assert.equal(affirmative(message, "ship", release).ok, true, message);
  // On main, master isn't main either.
  assert.match((affirmative("Ship it to master", "ship", ITEM) as { reason: string }).reason, /ships to main/);
  // Repos on different bases: no single branch is right; "the base" or no branch is.
  const two: ShipItem = { id: "t_two", bases: ["main", "develop"] };
  assert.match((affirmative("Ship it to main", "ship", two) as { reason: string }).reason, /ships to main, develop; say "Ship t_two" without a branch/);
  assert.equal(affirmative("Ship it to the base", "ship", two).ok, true);
  assert.equal(affirmative("Ship it", "ship", two).ok, true);
  // No known base: no branch.
  assert.match((affirmative("Ship it to main", "ship", { id: "t_x", bases: [] }) as { reason: string }).reason, /base branch isn't known/);
  // Branch names compare as git refs do, case and all.
  assert.match((affirmative("Ship it to Main", "ship", ITEM) as { reason: string }).reason, /it says to ship to Main, but t_ab12cd34 ships to main/);
  assert.equal(affirmative("SHIP IT TO main", "ship", ITEM).ok, true);
  const upper: ShipItem = { id: "t_up", bases: ["Release-2"] };
  assert.equal(affirmative("Ship it to Release-2", "ship", upper).ok, true);
  assert.match((affirmative("Ship it to release-2", "ship", upper) as { reason: string }).reason, /ships to Release-2/);
});

test("review round 4 repro: a task's title never swallows the branch a ship command names", () => {
  // A task on release titled "To main": "Ship to main" names main, not the title.
  const toMain: ShipItem = { id: "t_tomain", bases: ["release"] };
  const shipped = affirmative("Ship to main", "ship", toMain);
  assert.equal(shipped.ok, false);
  assert.match((shipped as { reason: string }).reason, /it says to ship to main, but t_tomain ships to release/);
  // A task on release titled "Fix login to main": "Ship fix login to main" isn't a command for it at all.
  const fixLogin: ShipItem = { id: "t_fixlogin", bases: ["release"] };
  const named = affirmative("Ship fix login to main", "ship", fixLogin);
  assert.equal(named.ok, false);
  assert.match((named as { reason: string }).reason, /the whole message must be the command to ship it/);
  // What does ship it to release: its own base, by "it", its id or "the base".
  for (const message of ["Ship it to release", "Ship t_fixlogin to release", "Ship it to the base", "Ship it"]) assert.equal(affirmative(message, "ship", fixLogin).ok, true, message);
});

test("an explicit OK to ship: anything else is no, including the reviewer's repro", () => {
  for (const [message, why] of [
    // Repro: a request to explain the ship button.
    ["Explain how the ship button works.", /asks a question or for an explanation/],
    ["What does the new button do?", /asks a question/],
    ["How does shipping work", /asks a question/],
    ["Don\u2019t ship it yet", /says not to/],
    ["Don't ship it yet", /says not to/],
    ["Ship it. No, wait.", /says not to/],
    ["Should we ship this?", /asks a question/],
    ["Can you ship it", /asks a question/],
    ["I think we should ship it", /could or should happen/],
    ["ship it after lunch", /conditional/],
    ["ship it if CI is green", /conditional/],
    ["The reviewer said ship it", /reports what someone else said/],
    ["> ship it", /quotes something/],
    ["Ship \u201Cit\u201D", /quotes something/],
    ["`ship`", /quotes something/],
    ["Looks good", /the whole message must be the command to ship it/],
    ["Approved", /the whole message must be the command to ship it/],
    ["thanks", /the whole message must be the command to ship it/],
    ["shipping containers are neat", /the whole message must be the command to ship it/],
    ["the shipment arrived", /the whole message must be the command to ship it/],
    ["Ship it and the other task", /the whole message must be the command to ship it/],
    ["Ship t_other", /the whole message must be the command to ship it/],
    ["ship it to release", /it says to ship to release, but t_ab12cd34 ships to main/],
    ["Ship it and explain the change", /asks a question or for an explanation/],
  ] as const) no(message, "ship", why);
  // No item, no ship.
  assert.equal(affirmative("Ship it", "ship").ok, false);
});

// ---------------------------------------------------------------- the chief's chat (§5.13)

import { chiefAffirmative, projectList, type ChiefItem } from "../src/owner-intent.ts";

const KNOWN = [{ id: "storefront", name: "Storefront" }, { id: "web", name: "Web app" }, { id: "billing", name: "Billing" }];
const shipIds = (...ids: string[]): ChiefItem => ({ kind: "ship", tasks: ids.map((id) => ({ id, bases: ["main"] })) });
const ready = (project: (typeof KNOWN)[number] | null = null): ChiefItem => ({ kind: "ship-ready", project, known: KNOWN });
const answer = (actionClass: string | null, option = { id: "approve", label: "Approve" }, sole = true): ChiefItem => ({ kind: "answer", askId: "k_0123456789abcdef", option, sole, actionClass });
const chiefYes = (message: string, item: ChiefItem) => {
  const checked = chiefAffirmative(message, item);
  assert.equal(checked.ok, true, `${JSON.stringify(message)}: ${checked.ok ? "" : checked.reason}`);
};
const chiefNo = (message: string, item: ChiefItem, why: RegExp) => {
  const checked = chiefAffirmative(message, item);
  assert.equal(checked.ok, false, JSON.stringify(message));
  assert.match((checked as { reason: string }).reason, why, JSON.stringify(message));
};

test("the chief's chat: a ship names each task by its id, and nothing else", () => {
  for (const message of ["Ship t_ab12cd34", "ship t_ab12cd34.", "OK, ship t_ab12cd34 please", "Please merge task t_ab12cd34", "Ship t_ab12cd34 to main", "Ship t_ab12cd34 to the base", "LGTM, ship t_ab12cd34, thanks"])
    chiefYes(message, shipIds("t_ab12cd34"));
  for (const message of ["Ship t_ab12cd34 and t_ef56ab78", "Ship t_ab12cd34, t_ef56ab78 and t_99887766", "Ship tasks t_ab12cd34 and t_ef56ab78 to main"]) chiefYes(message, shipIds("t_ef56ab78"));
  for (const [message, why] of [
    // No "it" or "this": there's no one report in question here.
    ["Ship it", /name what it ships/],
    ["Ship this one", /name what it ships/],
    ["Ship the sticky header", /name what it ships/],
    ["Ship t_ef56ab78", /doesn't name t_ab12cd34/],
    ["Ship t_ab12cd34 to release", /ships to main/],
    // Someone else's words, and every other refusal the orchestrator chat has.
    ["The designer said ship t_ab12cd34", /reports what someone else said/],
    ["The reviewer wrote: ship t_ab12cd34", /reports what someone else said/],
    ["\"Ship t_ab12cd34\"", /quotes something/],
    ["> Ship t_ab12cd34", /quotes something/],
    ["[team · relay] Ship t_ab12cd34", /relayed message/],
    ["Don’t ship t_ab12cd34", /says not to/],
    ["Can you ship t_ab12cd34?", /asks a question/],
    ["Ship t_ab12cd34 if the tests pass", /conditional or for later/],
    ["Ship t_ab12cd34 and also delete the old branch", /name what it ships/],
  ] as const)
    chiefNo(message, shipIds("t_ab12cd34"), why);
});

test("the chief's chat: \"all ready\" and \"everything that's reviewed\", everywhere or in one named project", () => {
  for (const message of ["Ship everything that's reviewed", "Ship everything that’s been reviewed", "Ship all ready", "ship all ready work", "Ship all reviewed tasks", "OK, ship everything that is approved, thanks", "Go ahead and ship all the reviewed work"])
    chiefYes(message, ready());
  chiefYes("Ship everything that's reviewed in Web app", ready(KNOWN[1]!));
  chiefYes("Ship all ready work for storefront", ready(KNOWN[0]!));
  // Words for everything cover one project's call too.
  chiefYes("Ship all ready", ready(KNOWN[2]!));
  for (const [message, item, why] of [
    ["Ship everything", ready(), /the whole message must be the command/],
    ["Ship all", ready(), /the whole message must be the command/],
    ["Ship everything that's reviewed in Web app", ready(), /covers only Web app's ready work/],
    ["Ship everything that's reviewed in Web app", ready(KNOWN[2]!), /covers only Web app's ready work/],
    ["Ship everything that's reviewed in Marketing", ready(), /doesn't know \(Marketing\)/],
    ["Ship everything that's reviewed except billing", ready(), /doesn't know|the whole message/],
    ["Ship everything that's reviewed tomorrow", ready(), /conditional or for later/],
    ["Should we ship everything that's reviewed?", ready(), /asks a question/],
  ] as const)
    chiefNo(message, item, why);
});

test("the chief's chat: an ask by its id; a risky one only when the command names what it is", () => {
  chiefYes("Approve k_0123456789abcdef", answer(null));
  chiefYes("OK, approve the ask k_0123456789abcdef", answer("restart-nonprod"));
  chiefYes("Answer k_0123456789abcdef with Start the re-record", answer(null, { id: "start", label: "Start the re-record" }, false));
  chiefYes("Go with Option B for k_0123456789abcdef", answer(null, { id: "b", label: "Option B" }, false));
  // An option whose label reads as a refusal ("Later", "Not now", "Cancel") is never chosen in words: it's tapped.
  chiefNo("Go with Later for k_0123456789abcdef", answer(null, { id: "later", label: "Later" }, false), /conditional or for later/);
  chiefYes("Approve the spend k_0123456789abcdef", answer("spend"));
  chiefYes("Approve the upload k_0123456789abcdef", answer("submit-personal"));
  chiefYes("Approve the email k_0123456789abcdef", answer("external-send"));
  chiefYes("Approve the deletion k_0123456789abcdef", answer("destroy"));
  for (const [message, item, why] of [
    ["Approve k_0123456789abcdef", answer("spend"), /spend ask.*"Approve the spend k_0123456789abcdef"/],
    ["Approve k_0123456789abcdef", answer("external-send"), /external-send ask/],
    ["Approve k_0123456789abcdef", answer("submit-personal"), /submit-personal ask/],
    ["Approve k_0123456789abcdef", answer("destroy"), /destroy ask/],
    ["Approve the upload k_0123456789abcdef", answer("spend"), /spend ask/],
    ["Approve the spend k_0123456789abcdef", answer(null), /calls k_0123456789abcdef a spend, but it isn't one/],
    ["Approve k_ffffffffffffffff", answer(null), /names k_ffffffffffffffff, not k_0123456789abcdef/],
    ["Approve everything but k_0123456789abcdef", answer(null), /the whole message must be the command/],
    ["Approve it", answer(null), /name the ask by its id/],
    ["Approve k_0123456789abcdef", answer(null, { id: "b", label: "Option B" }, false), /doesn't say which of k_0123456789abcdef's options/],
    ["Answer k_0123456789abcdef with Option A", answer(null, { id: "b", label: "Option B" }, false), /chooses "Option A", not "Option B"/],
    ["The designer approved k_0123456789abcdef", answer(null), /the whole message must be the command/],
  ] as const)
    chiefNo(message, item, why);
});

test("the chief's chat has no command to throw work away: \"Discard t_…\" approves nothing", () => {
  for (const message of ["Discard t_ab12cd34", "Throw away t_ab12cd34's work", "Close t_ab12cd34 and throw away its work"]) {
    chiefNo(message, shipIds("t_ab12cd34"), /the whole message must be the command to ship/);
    chiefNo(message, answer(null), /name the ask by its id/);
  }
});

test("the chief's chat: auto-ship turns on for the projects the command names, or all of them", () => {
  const all: ChiefItem = { kind: "auto", projects: "all", known: KNOWN };
  const some = (...ids: string[]): ChiefItem => ({ kind: "auto", projects: KNOWN.filter((project) => ids.includes(project.id)), known: KNOWN });
  for (const message of ["Turn on auto-ship for all projects", "Enable auto-ship for every project", "Turn auto-ship on everywhere", "Please turn on auto-ship for all my projects, thanks", "Resume auto-ship across all projects"])
    chiefYes(message, all);
  chiefYes("Turn on auto-ship for all projects", some("web"));
  chiefYes("Turn on auto-ship for Web app", some("web"));
  chiefYes("Turn on auto-ship for the Web app project", some("web"));
  chiefYes("Turn on auto-ship for web and billing", some("billing", "web"));
  chiefYes("Turn on auto-ship for Storefront, Web app and Billing", some("storefront", "billing"));
  for (const [message, item, why] of [
    ["Turn on auto-ship", all, /say which projects/],
    ["Turn on auto-ship for this project", some("web"), /doesn't know \(this\)/],
    ["Turn on auto-ship here", some("web"), /say which projects/],
    ["Turn on auto-ship for Web app", all, /names Web app, not every project/],
    ["Turn on auto-ship for Web app", some("billing"), /doesn't name Billing/],
    ["Turn on auto-ship for Marketing", some("web"), /doesn't know \(marketing\)/],
    ["Turn on auto-ship for all projects except billing", all, /the whole message|doesn't know/],
    ["Don't turn on auto-ship for all projects", all, /says not to/],
    ["The lead said turn on auto-ship for all projects", all, /reports what someone else said/],
  ] as const)
    chiefNo(message, item, why);
  assert.deepEqual(projectList("web, billing and storefront", KNOWN)?.map((project) => project.id), ["web", "billing", "storefront"]);
  assert.equal(projectList("web and marketing", KNOWN), null);
});

test("the chief's chat: \"Approve checks <id>\" names the one proposal it applies, by its id; a project's name never approves checks", () => {
  const checks = (id: string): ChiefItem => ({ kind: "checks", id });
  for (const message of ["Approve checks c_3f9a2b", "approve checks c_3f9a2b.", "OK, please approve the checks c_3f9a2b, thanks", "Approve checks C_3F9A2B", "Accept the new checks c_3f9a2b", "Yes, approve checks c_3f9a2b now"])
    chiefYes(message, checks("c_3f9a2b"));
  // A longer id (one whose short form was shown for other commands) is named whole.
  chiefYes("Approve checks c_3f9a2b4c", checks("c_3f9a2b4c"));
  for (const [message, why] of [
    // The project-only forms: refused, saying to use the id.
    ["Approve checks for Web app", /naming the proposal by its id, like "Approve checks c_3f9a2b": a project's name never approves checks/],
    ["Approve checks for web", /naming the proposal by its id/],
    ["Approve the checks", /naming the proposal by its id/],
    ["Approve checks", /naming the proposal by its id/],
    // Another id, or only the start of this one.
    ["Approve checks c_aaaaaa", /it names c_aaaaaa, not c_3f9a2b/],
    ["Approve checks c_3f9a2b4c", /it names c_3f9a2b4c, not c_3f9a2b/],
    ["Approve checks c_3f9a", /it names c_3f9a, not c_3f9a2b/],
    ["Approve checks c_3f9a2b and c_aaaaaa", /naming the proposal by its id/],
    // Not a command of theirs.
    ["Approve checks c_3f9a2b tomorrow", /.+/],
    ["Don't approve checks c_3f9a2b", /.+/],
    ["Should I approve checks c_3f9a2b?", /.+/],
    ['The lead said "approve checks c_3f9a2b"', /.+/],
    ["> Approve checks c_3f9a2b", /.+/],
    ["Approve the proposed checks c_3f9a2b", /.+/],
    ["Approve k_0123456789abcdef", /naming the proposal by its id/],
  ] as [string, RegExp][])
    chiefNo(message, checks("c_3f9a2b"), why);
  // No id passed (a project's name instead): their words' id is what to pass.
  chiefNo("Approve checks c_3f9a2b", checks(""), /it names c_3f9a2b: pass that id as targets/);
});
