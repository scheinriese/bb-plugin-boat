// How a native Harbormaster decision (boat_needs_you) reads as a Team ask.
// Pure, so the mapping can be tested directly and replayed in the preview.
import type { Decision } from "../store.ts";
import { becauseText } from "../../contract-team.ts";
import { decisionRecommended, recommendationBecause } from "../../decision-choice.ts";

/**
 * The stored ask's bounds (contract-team askInputSchema). They match 0.3.0,
 * so a downgraded install still reads every adopted ask.
 */
export const NATIVE_ASK_LIMITS = {
  title: 80,
  unblocks: 120,
  context: 12000,
  label: 100,
  effect: 4000,
} as const;
/** What the engine writes when it can't say what an answer unblocks; the UI hides it. */
export const GENERIC_NATIVE_UNBLOCKS = "Continuing the project work";
const FALLBACK_TITLE = "Answer this project question";

const oneLine = (text: string | null | undefined) =>
  (text ?? "").replace(/\s+/g, " ").trim();
const fits = (max: number) => (text: string | null | undefined) =>
  !!text && text.length <= max;
/** Abbreviations whose period never ends a sentence ("e.g.", "i.e.", "vs."). */
const ABBREVIATION =
  /(?:^|[\s("'“‘])(?:e\.g|i\.e|vs|etc|cf|approx|incl|esp|viz|Mr|Mrs|Ms|Dr)\.$/i;
/**
 * The first sentence, when the text has more than one: it ends at ".", "?" or
 * "!" followed by a word that starts with a capital letter or a digit, and
 * never at an abbreviation's period, so it can't look cut.
 */
function firstSentence(text: string) {
  for (const end of text.matchAll(/[.?!](?=\s+["'“‘(]?[A-Z0-9])/g)) {
    const sentence = text.slice(0, end.index + 1);
    if (end[0] !== "." || !ABBREVIATION.test(sentence)) return sentence;
  }
  return null;
}

/**
 * Bound stored text to the schema at a word boundary and mark the cut with an
 * ellipsis. For long bodies (context, effects, labels) and the task in a
 * "Decide: <task>" title; never for a decision's own question as a title.
 */
export function boundText(text: string, max: number) {
  if (text.length <= max) return text;
  const room = text.slice(0, max - 1);
  const space = room.search(/\s\S*$/);
  return (space > max / 2 ? room.slice(0, space) : room).trimEnd() + "…";
}

/** Harbormaster's stale-sandbox question (service.ts warnBeforeRetention). */
const STALE_SANDBOX =
  /^"(.+)" hasn't shipped, and (boat deletes its stopped sandbox in about \d+ days?)\. Ship it, or let it go\?$/;

export interface NativeAskText {
  /** A complete, concise title that fits the schema: never cut mid-word. */
  title: string;
  /** One specific meta line (the context line or the task), or the hidden placeholder. */
  unblocks: string;
  /** The full question, then the decision's context line, bounded for the schema. */
  context: string;
}

/**
 * Title, meta line and full text for an adopted decision. The title is the
 * first complete wording that fits: the decision's short label, a short form
 * of a known question, the question itself or its first sentence, then
 * "Decide: <task>" when the asking task is known. The full question stays in
 * the context, for the tooltip, the accessible label and the detail view; the
 * native decision itself is never changed.
 */
export function nativeAskText(
  decision: Pick<Decision, "question" | "context" | "shortLabel">,
  taskTitle?: string | null,
): NativeAskText {
  const question = oneLine(decision.question);
  const stale = STALE_SANDBOX.exec(question);
  const task = oneLine(stale ? stale[1] : taskTitle) || null;
  const title = [
    oneLine(decision.shortLabel),
    ...(stale
      ? [`Ship or let go: ${task}`, `Ship: ${task}`, "Ship or let go of unshipped work"]
      : []),
    question,
    firstSentence(question),
    task && boundText(`Decide: ${task}`, NATIVE_ASK_LIMITS.title),
    FALLBACK_TITLE,
  ].find(fits(NATIVE_ASK_LIMITS.title))!;
  const line = oneLine(decision.context?.split("\n")[0]);
  // The task goes in the meta line only when the title doesn't already name it.
  const unnamed = task && !title.includes(task) ? task : null;
  const unblocks =
    [line, firstSentence(line), unnamed, stale?.[2]]
      .map((text) => (text && !ABBREVIATION.test(text) ? text.replace(/\.$/, "") : text))
      .find(fits(NATIVE_ASK_LIMITS.unblocks)) ?? GENERIC_NATIVE_UNBLOCKS;
  return { title, unblocks, context: nativeContext(decision) };
}

/**
 * The question in full, then the context. Over the schema's bound, the
 * context is shortened first, then the question, both at word boundaries.
 */
function nativeContext(decision: Pick<Decision, "question" | "context">) {
  const max = NATIVE_ASK_LIMITS.context;
  const question = decision.question.trim();
  const context = decision.context?.trim() ?? "";
  if (!context || context === question) return boundText(question, max);
  const room = max - question.length - 2;
  // A question that leaves no useful room takes priority; the context is omitted.
  return room >= 40
    ? `${question}\n\n${boundText(context, room)}`
    : boundText(question, max);
}

/** An option's button label and what confirming it does. */
export function nativeOption(question: string, option: string) {
  const label =
    boundText(oneLine(option), NATIVE_ASK_LIMITS.label) ||
    "Answer in your own words";
  const body = question.trim();
  return {
    label,
    effect: `${boundText(body, NATIVE_ASK_LIMITS.effect - label.length - 1)}\n${label}`,
  };
}

/**
 * The option a decision's orchestrator recommends, by its place in the
 * adopted ask's options (their ids are those places), and why: the words of
 * its recommendation after the option ("Ship it: the review passed" gives
 * "the review passed"). Null when it recommends none of them.
 */
export function nativeRecommendation(
  decision: Pick<Decision, "options" | "optionDetails" | "recommendation">,
): { index: number; because: string } | null {
  const text = oneLine(decision.recommendation);
  const options = decision.options.length ? decision.options : text ? [text] : [];
  const label = decisionRecommended({
    options: decision.options,
    optionDetails: decision.optionDetails,
    recommendation: decision.recommendation,
  });
  const index = label === null ? -1 : options.indexOf(label);
  if (index < 0 || index >= 8) return null;
  return { index, because: boundText(becauseText(recommendationBecause(text, label!)), 160) };
}
