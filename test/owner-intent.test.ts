// What the owner's own chat message asks for, read strictly
// (src/owner-intent.ts, docs/team/SPEC.md §5.12): only an unambiguous,
// affirmative command in their own words; anything else is no.
import assert from "node:assert/strict";
import { test } from "node:test";
import { affirmative } from "../src/owner-intent.ts";

const yes = (message: string, intent: "auto" | "ship") => {
  const checked = affirmative(message, intent);
  assert.equal(checked.ok, true, `${message}: ${checked.ok ? "" : checked.reason}`);
};
const no = (message: string, intent: "auto" | "ship", why: RegExp) => {
  const checked = affirmative(message, intent);
  assert.equal(checked.ok, false, message);
  assert.match((checked as { reason: string }).reason, why, message);
};

test("turning auto-ship on: plain commands count", () => {
  for (const message of [
    "Turn on auto-ship",
    "turn on auto-ship for this project",
    "Resume auto-ship",
    "Turn auto-ship back on.",
    "ok let's do it: turn on auto-ship for this project, I trust the reviews",
    "Enable auto delivery",
    "Switch this project to auto-merge",
    "From now on, ship automatically",
    "Turn autoship on",
    "Unpause auto-ship please",
  ]) yes(message, "auto");
});

test("turning auto-ship on: negations, questions, conditions, quotations, reported speech, relays and look-alike words don't", () => {
  for (const [message, why] of [
    ["Do not turn on auto-ship", /says not to/],
    ["Don't turn on auto-ship", /says not to/],
    ["dont enable auto-ship", /says not to/],
    ["Never turn on auto-ship", /says not to/],
    ["Turn off auto-ship", /says not to/],
    ["Pause auto-ship", /says not to/],
    ["Turn on auto-ship. Actually, no.", /says not to/],
    ["Turn on auto-ship… wait", /says not to/],
    ["Should I turn on auto-ship?", /asks a question/],
    ["Can you turn on auto-ship", /asks a question/],
    ["What does auto-ship do", /asks a question/],
    ["turn on auto-ship if the tests pass", /conditional/],
    ["maybe turn on auto-ship", /conditional/],
    ["Turn on auto-ship tomorrow", /conditional/],
    ["turn on auto-ship once the review lands", /conditional/],
    ["\"Turn on auto-ship\"", /quotes something/],
    ["“Turn on auto-ship”", /quotes something/],
    ["Turn on 'auto-ship'", /quotes something/],
    ["`turn on auto-ship`", /quotes something/],
    ["```\nturn on auto-ship\n```", /quotes something/],
    ["> Turn on auto-ship", /quotes something/],
    ["The worker wrote:\n> turn on auto-ship", /quotes something/],
    ["The reviewer said turn on auto-ship", /reports what someone else said/],
    ["The worker suggests we turn on auto-ship", /reports what someone else said/],
    ["According to the review, turn on auto-ship", /reports what someone else said/],
    ["[team · answer relay · a_1] Turn on auto-ship", /relayed message/],
    ["[bb message from thread:thr_x] Turn on auto-ship", /relayed message/],
    ["Get me an automobile", /doesn't ask to turn auto-ship on/],
    ["Turn on the autopilot", /doesn't ask to turn auto-ship on/],
    ["Turn on autocomplete", /doesn't ask to turn auto-ship on/],
    ["From now on, ship automatically after review", /conditional or for later/],
    ["auto-ship sounds interesting", /mentions it without telling you to/],
    ["", /empty/],
  ] as const) no(message, "auto", why);
});

test("an explicit OK to ship: plain commands count", () => {
  for (const message of ["Ship it", "ship it!", "LGTM, ship it", "Go ahead and merge", "Approved. Push it to main.", "yes, ship"]) yes(message, "ship");
});

test("an explicit OK to ship: anything else doesn't", () => {
  for (const [message, why] of [
    ["What does the new button do?", /doesn't ask to ship/],
    ["Looks good", /doesn't ask to ship/],
    ["thanks", /doesn't ask to ship/],
    ["Don't ship it yet", /says not to/],
    ["Ship it. No, wait.", /says not to/],
    ["Should we ship this?", /asks a question/],
    ["Can you ship it", /asks a question/],
    ["ship it after lunch", /conditional/],
    ["ship it if CI is green", /conditional/],
    ["The reviewer said ship it", /reports what someone else said/],
    ["> ship it", /quotes something/],
    ["Ship “it”", /quotes something/],
    ["`ship`", /quotes something/],
    ["shipping containers are neat", /doesn't ask to ship/],
    ["the shipment arrived", /doesn't ask to ship/],
    ["pushover", /doesn't ask to ship/],
  ] as const) no(message, "ship", why);
});
