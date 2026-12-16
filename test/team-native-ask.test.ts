// How a native Harbormaster decision reads as a Team ask: concise complete
// titles (never cut mid-word), one specific meta line, the full question kept
// within the bounds 0.3.0 reads. Fictional fixtures from docs/team/EXAMPLE-DAY.md.
import assert from "node:assert/strict";
import { test } from "node:test";
import { askInputSchema, optionLabel } from "../contract-team.ts";
import {
  boundText,
  GENERIC_NATIVE_UNBLOCKS,
  NATIVE_ASK_LIMITS,
  nativeAskText,
  nativeOption,
} from "../src/team/native-ask.ts";

/** Harbormaster's stale-sandbox question, as service.ts writes it. */
const stale = (title: string, days = 4) =>
  `"${title}" hasn't shipped, and boat deletes its stopped sandbox in about ${days} day${days === 1 ? "" : "s"}. Ship it, or let it go?`;
const decision = (
  question: string,
  extra: { context?: string | null; shortLabel?: string | null } = {},
) => ({ question, context: null, shortLabel: null, ...extra });
/** Every adopted ask must still parse with the stored ask schema (the same bounds as 0.3.0). */
function storable(text: ReturnType<typeof nativeAskText>) {
  askInputSchema.parse({
    memberId: "m_lead",
    verb: "Decide",
    ...text,
    options: [{ id: "0", label: "Ship it", effect: "Ship it", tier: "confirm" }],
    secondary: "Not now",
  });
  assert.ok(text.title.length <= NATIVE_ASK_LIMITS.title);
  assert.ok(text.unblocks.length <= NATIVE_ASK_LIMITS.unblocks);
  assert.ok(text.context.length <= NATIVE_ASK_LIMITS.context);
}

test("the stale-sandbox decision gets a short form that names its task, never a mid-word cut", () => {
  const short = nativeAskText(decision(stale("Fix the checkout total rounding")));
  assert.equal(short.title, "Ship or let go: Fix the checkout total rounding");
  assert.equal(short.unblocks, "boat deletes its stopped sandbox in about 4 days");
  assert.equal(short.context, stale("Fix the checkout total rounding"), "the full question is kept");
  storable(short);

  // 74 characters: "Ship or let go: " would pass the 80-character title, "Ship: " fits.
  const task = "Fix the checkout total rounding and check every pricing layout on staging";
  const long = nativeAskText(decision(stale(task)));
  assert.equal(long.title, `Ship: ${task}`);
  assert.equal(long.unblocks, "boat deletes its stopped sandbox in about 4 days");
  storable(long);

  // Too long to name in the title: the task moves to the meta line instead.
  const longer = `${task} and the docs site pricing table`;
  const named = nativeAskText(decision(stale(longer, 1)));
  assert.equal(named.title, "Ship or let go of unshipped work");
  assert.equal(named.unblocks, longer);
  storable(named);
  assert.doesNotMatch(
    [short.title, long.title, named.title].join("\n"),
    /hasn'|hasn$/,
    "the observed mid-word cut never returns",
  );
});

test("a short label wins, then the whole question, then its first sentence, then a complete fallback", () => {
  const labelled = nativeAskText(
    decision("Which pricing page layout should we build?", {
      shortLabel: "Pick a pricing page layout",
    }),
  );
  assert.equal(labelled.title, "Pick a pricing page layout");
  // A long short label isn't cut either: the question takes over.
  assert.equal(
    nativeAskText(
      decision("Which pricing page layout?", { shortLabel: "x ".repeat(50).trim() }),
    ).title,
    "Which pricing page layout?",
  );
  const question = "The build Mac is offline: where should the Safari check run?";
  assert.equal(nativeAskText(decision(question)).title, question);
  const twoSentences =
    "Where should the Safari check run? The build Mac is offline from 14:00 to 17:30, and Iris's sandbox can run WebKit.";
  assert.equal(
    nativeAskText(decision(twoSentences)).title,
    "Where should the Safari check run?",
  );
  const oneLong =
    "Should the membership page show the yearly plan first when the visitor arrives from the pricing page and the membership is active";
  const fallback = nativeAskText(decision(oneLong));
  assert.equal(fallback.title, "Answer this project question");
  assert.equal(fallback.context, oneLong, "the full question stays for the tooltip and detail");
  storable(fallback);
  // Whatever the input, the title is a complete wording: never a prefix cut mid-word.
  for (const text of [labelled, fallback, nativeAskText(decision(twoSentences))])
    assert.doesNotMatch(text.title, /…$/);
});

test("a long single-sentence question names its task, Decide: <task>, before the generic fallback", () => {
  const oneLong =
    "Should the membership page show the yearly plan first when the visitor arrives from the pricing page and the membership is active";
  const named = nativeAskText(decision(oneLong), "Fix the docs search index");
  assert.equal(named.title, "Decide: Fix the docs search index");
  assert.equal(named.unblocks, GENERIC_NATIVE_UNBLOCKS, "the title already names the task");
  assert.equal(named.context, oneLong, "the full question is kept");
  storable(named);
  // A task too long for the title is bounded at a word boundary; the meta line names it in full.
  const task =
    "Fix the checkout total rounding and check every pricing layout on staging and on the docs site";
  const long = nativeAskText(decision(oneLong), task);
  assert.equal(
    long.title,
    "Decide: Fix the checkout total rounding and check every pricing layout on…",
  );
  assert.ok(long.title.length <= NATIVE_ASK_LIMITS.title);
  assert.ok(task.startsWith(long.title.slice("Decide: ".length, -1)), "cut between words");
  assert.equal(long.unblocks, task);
  storable(long);
  // A complete question, its first sentence or a short label still come first.
  assert.equal(nativeAskText(decision("Variant A or B?"), "Fix the docs search index").title, "Variant A or B?");
  assert.equal(
    nativeAskText(decision(oneLong, { shortLabel: "Yearly plan first?" }), "Fix the docs search index").title,
    "Yearly plan first?",
  );
  // No task known: the generic, complete fallback.
  assert.equal(nativeAskText(decision(oneLong)).title, "Answer this project question");
});

test("abbreviations never end the first sentence, so a title can't look cut", () => {
  const cases: [string, string][] = [
    [
      "Which payment provider should checkout use, e.g. Stripe or Paddle? Iris compared both on the staging pricing page last week.",
      "Which payment provider should checkout use, e.g. Stripe or Paddle?",
    ],
    [
      "Should checkout keep one currency, i.e. EUR for every account? The pricing page shows three today and support asks weekly.",
      "Should checkout keep one currency, i.e. EUR for every account?",
    ],
    [
      "Comparison table vs. Three cards: which layout should the pricing page use? Iris has screenshots of both at three widths.",
      "Comparison table vs. Three cards: which layout should the pricing page use?",
    ],
  ];
  for (const [question, title] of cases) {
    const text = nativeAskText(decision(question));
    assert.equal(text.title, title);
    assert.doesNotMatch(text.title, /\b(?:e\.g|i\.e|vs)\.$/, "never ends on an abbreviation");
    storable(text);
  }
  // A lowercase word after a period isn't a new sentence either.
  assert.equal(
    nativeAskText(
      decision("Should the docs site move to v2. the search index and every redirect would change with it, and the release notes too?"),
    ).title,
    "Answer this project question",
  );
  // With only abbreviations to split on, there is no first sentence to use.
  const only = nativeAskText(
    decision("Should we migrate every invoice for the big accounts, e.g. Acme and Globex, to the new ledger format this quarter"),
  );
  assert.equal(only.title, "Answer this project question");
  // The meta line keeps an abbreviation's period and splits on real sentences only.
  assert.equal(
    nativeAskText(
      decision("Variant A or B?", {
        context: "Iris compared fonts, spacing, colours etc. on the staging pricing page, e.g. Inter vs. the system font, at three widths and in both themes, and wrote it up.",
      }),
    ).unblocks,
    GENERIC_NATIVE_UNBLOCKS,
    "one long sentence with abbreviations is never split at them",
  );
  assert.equal(
    nativeAskText(decision("Variant A or B?", { context: "Fonts, spacing, colours etc." })).unblocks,
    "Fonts, spacing, colours etc.",
  );
});

test("the meta line is the decision's own context line or its task, never the generic placeholder", () => {
  const withContext = nativeAskText(
    decision(stale("Fix the checkout total rounding"), {
      context: "Checking the checkout fix on staging before the sandbox expires.\nSecond line.",
    }),
  );
  assert.equal(
    withContext.unblocks,
    "Checking the checkout fix on staging before the sandbox expires",
  );
  assert.equal(
    withContext.context,
    `${stale("Fix the checkout total rounding")}\n\nChecking the checkout fix on staging before the sandbox expires.\nSecond line.`,
    "the question and the whole context are stored",
  );
  const fromTask = nativeAskText(
    decision("Variant A or B?"),
    "Fix the docs search index",
  );
  assert.equal(fromTask.unblocks, "Fix the docs search index");
  const nothing = nativeAskText(decision("Variant A or B?"));
  assert.equal(nothing.unblocks, GENERIC_NATIVE_UNBLOCKS, "hidden by the surfaces");
  const longLine = nativeAskText(
    decision("Variant A or B?", {
      context: `Iris compared both variants on the staging pricing page. ${"She measured every layout at three widths. ".repeat(4)}`,
    }),
  );
  assert.equal(longLine.unblocks, "Iris compared both variants on the staging pricing page");
});

test("the stored text stays within the bounds 0.3.0 reads, trimming context before the question", () => {
  const question = `${"Should Docs 2.4 ship with the new search index ".repeat(240)}now?`;
  assert.equal(question.length, 11284);
  const context = "The release notes list every change since 2.3. ".repeat(20).trim();
  const both = nativeAskText(decision(question, { context }));
  storable(both);
  assert.ok(both.context.startsWith(`${question}\n\n`), "the question is kept whole");
  assert.match(both.context, /\S…$/, "the context is shortened at a word boundary");
  assert.equal(both.context.length <= NATIVE_ASK_LIMITS.context, true);

  const huge = `${"word ".repeat(2600)}end?`;
  const alone = nativeAskText(decision(huge, { context: "Context that no longer fits." }));
  storable(alone);
  assert.match(alone.context, /^word word .*word…$/s, "an over-limit question is cut at a word, context omitted");
  assert.doesNotMatch(alone.context, /Context that/);
  assert.equal(boundText("short", 10), "short");
  assert.equal(boundText("one two three four", 12), "one two…");
});

test("option labels and effects stay within their bounds and always name the whole option", () => {
  const option = nativeOption(stale("Fix the checkout total rounding"), "Ship it");
  assert.deepEqual(option, {
    label: "Ship it",
    fullLabel: null,
    effect: `${stale("Fix the checkout total rounding")}\nShip it`,
  });
  const long = nativeOption("q ".repeat(3000), "Let it go");
  assert.ok(long.effect.length <= NATIVE_ASK_LIMITS.effect);
  assert.ok(long.effect.endsWith("…\nLet it go"));
  // A long option: a bounded copy for 0.3.0 in label, the whole option for
  // the owner in fullLabel, and the confirm restates the whole option.
  const sentence =
    "Run it with WebKit in Iris's sandbox, attach screenshots of every breakpoint, then post them to the release thread";
  assert.ok(sentence.length > 100);
  const whole = nativeOption("Which?", sentence);
  assert.ok(whole.label.length <= NATIVE_ASK_LIMITS.label);
  assert.equal(whole.fullLabel, sentence);
  assert.equal(optionLabel(whole), sentence);
  assert.ok(whole.effect.endsWith(`\n${sentence}`));
  assert.equal(nativeOption("Which?", "x".repeat(200)).label.length, 100);
  assert.equal(nativeOption("Which?", "x".repeat(200)).fullLabel, "x".repeat(200));
  assert.equal(nativeOption("Which?", "   ").label, "Answer in your own words");
});
