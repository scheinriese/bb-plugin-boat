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
