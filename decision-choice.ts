// How the owner answers a Harbormaster decision (boat_needs_you). Shared by
// every surface that offers its options (the overview's card, the chat tray,
// Team's Your move) and the server that lists them, so a tap means the same
// thing everywhere: which option is recommended, and what the tap sends.

/** Existing decisions store prose recommendations alongside plain option strings. */
export function recommendedOption(
  options: readonly string[],
  recommendation: string,
): string | null {
  const text = recommendation.trim().toLowerCase();
  return (
    options.find((option) => {
      const label = option.trim().toLowerCase();
      return (
        text === label ||
        [":", " —", " –", " -", "."].some((separator) =>
          text.startsWith(label + separator),
        )
      );
    }) ?? null
  );
}

export interface DecisionChoices {
  options: readonly string[];
  optionDetails?: readonly { label: string; recommended?: boolean }[] | null;
  recommendation: string;
}

/** The option the orchestrator recommends: one flagged so, else the one its recommendation names. */
export function decisionRecommended(decision: DecisionChoices): string | null {
  const options = [
    ...new Set(
      decision.options.length ? decision.options : [decision.recommendation],
    ),
  ].filter(Boolean);
  return (
    decision.optionDetails?.find((option) => option.recommended)?.label ??
    recommendedOption(options, decision.recommendation)
  );
}

/**
 * Why the orchestrator recommends its option: the words of its recommendation
 * after the option itself ("Ship it: the review passed" gives "the review
 * passed"), without a leading "because" or a closing full stop. Empty when
 * the recommendation is only the option, or doesn't start with it.
 */
export function recommendationBecause(recommendation: string, option: string): string {
  const text = recommendation.replace(/\s+/g, " ").trim();
  const named = option.replace(/\s+/g, " ").trim();
  if (!named || !text.toLowerCase().startsWith(named.toLowerCase())) return "";
  return text
    .slice(named.length)
    .replace(/^\s*(?:[:.—–-]\s*)+/, "")
    .replace(/^because\s+/i, "")
    .replace(/\.$/, "")
    .trim();
}

/**
 * What a tap on an option sends (answerDecision): the recommended option
 * accepts the recommendation, any other option is the answer.
 */
export function decisionAnswer(
  id: string,
  option: string,
  recommended: string | null,
) {
  const accept = option === recommended;
  return { id, accept, answer: accept ? null : option };
}

/** What answerDecision reports back. */
export type DecisionResult =
  | { ok: true; delivered: boolean }
  | { ok: false; delivered: boolean; closed: "answered" | "withdrawn" };

/** What the owner reads once their answer is through. */
export function decisionOutcome(answer: string, result: DecisionResult) {
  if (result.ok)
    return result.delivered
      ? `You chose ${answer}`
      : "Answer saved. The chat is no longer available for delivery.";
  const closed =
    result.closed === "withdrawn" ? "withdrawn" : "answered elsewhere";
  return result.delivered
    ? `Your answer reached the chat, but the decision was ${closed} in the meantime.`
    : `The decision was ${closed} in the meantime. Your answer wasn't sent.`;
}
