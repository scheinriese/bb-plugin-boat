// What the owner's own chat message asks for, read strictly (docs/team/SPEC.md
// §5.12). Two questions only: does it turn auto-ship on (or resume it), and
// does it explicitly OK a ship. The answer is yes only for an unambiguous,
// affirmative command in the owner's own words. Anything else is no: a
// negation, a question, a condition, a quotation (quote marks, inline code, a
// code block or a "> " line), reported speech ("the reviewer said …"), a
// relay label, or a word that only contains the term ("automobile").

export type Intent = "auto" | "ship";

/** The terms each intent needs, as whole words. */
const TERMS: Record<Intent, RegExp> = {
  auto: /\b(auto[- ]?ship(s|ping)?|auto[- ]?delivery|auto[- ]?merge|automatic(ally)?|auto)\b/i,
  ship: /\b(ship|push|merge|approve[ds]?|lgtm)\b|\bgo ahead\b/i,
};

/** The command that makes a sentence with that term an instruction, as whole words. */
const COMMANDS: Record<Intent, RegExp> = {
  auto: /\b(turn|switch|flip|set|put|enable|activate|start|resume|unpause|use|let|make|go)\b|\bships? automatically\b/i,
  ship: /\b(ship|push|merge|approve[ds]?|lgtm)\b|\bgo ahead\b/i,
};

// Each list is checked as whole words, case-insensitively.
const NEGATION = /\b(no|not|don'?t|doesn'?t|didn'?t|do not|never|stop|cancel|pause|disable|off|without|wait|hold|isn'?t|aren'?t|won'?t|wouldn'?t|shouldn'?t|can'?t|cannot|couldn'?t|nope|nah|undo|revert|instead|rather)\b/i;
const CONDITION = /\b(if|unless|maybe|perhaps|later|tomorrow|once|after|until|whether|might|could|would|should|probably|possibly|eventually|someday)\b/i;
const QUESTION_START = /^\s*(should|shall|can|could|would|will|do|does|did|is|are|was|were|what|why|how|when|where|which|who|whom|whose)\b/i;
const REPORTED = /\b(said|says|say|wrote|writes|asked|asks|suggest(s|ed)?|recommend(s|ed)?|propos(e|es|ed)|claim(s|ed)?|according|quot(e|es|ed|ing)|replied|replies|told|tells|reported|reports|mentioned|mentions)\b/i;
const RELAY = /^\s*\[(team|boat|bb message)/i;
/** Quotation, in any of its forms: an agent's words pasted in, or a phrase held at arm's length. */
const QUOTED = /["“”„«»`]|^\s*>|(^|[\s(\[])'[^'\n]+'(?=$|[\s.,!?;:)\]])/m;

export type IntentCheck = { ok: true; sentence: string } | { ok: false; reason: string };

/**
 * Is `message` an unambiguous, affirmative command for `intent`? No sentence
 * may negate (so "Turn on auto-ship. Actually, no." is refused), every
 * sentence that mentions the term must be a plain statement (no question or
 * condition), and at least one must give the command.
 */
export function affirmative(message: string, intent: Intent): IntentCheck {
  const text = message.trim();
  if (text === "") return { ok: false, reason: "the message is empty" };
  if (RELAY.test(text)) return { ok: false, reason: "it's a relayed message, not the owner's own" };
  if (QUOTED.test(text)) return { ok: false, reason: "it quotes something (quote marks, code or a \"> \" line), so it isn't plainly the owner's own command" };
  if (REPORTED.test(text)) return { ok: false, reason: "it reports what someone else said rather than giving the command" };
  const sentences = text
    .split(/(?<=[.!?;])\s+|\n+/)
    .map((sentence) => sentence.trim())
    .filter(Boolean);
  const mentions = sentences.filter((sentence) => TERMS[intent].test(sentence));
  const what = intent === "auto" ? "turn auto-ship on" : "ship";
  if (mentions.length === 0) return { ok: false, reason: `it doesn't ask to ${what}` };
  // A negation anywhere ("Turn on auto-ship. Actually, no.") makes it ambiguous.
  const negated = sentences.find((sentence) => NEGATION.test(sentence));
  if (negated) return { ok: false, reason: `it says not to, or to stop ("${clip(negated)}")` };
  for (const sentence of mentions) {
    if (sentence.includes("?") || QUESTION_START.test(sentence)) return { ok: false, reason: `it asks a question about it ("${clip(sentence)}") rather than telling you to ${what}` };
    if (CONDITION.test(sentence)) return { ok: false, reason: `it's conditional or for later ("${clip(sentence)}")` };
  }
  const command = mentions.find((sentence) => COMMANDS[intent].test(sentence));
  if (!command) return { ok: false, reason: `it mentions it without telling you to ${what}` };
  return { ok: true, sentence: command };
}

function clip(text: string): string {
  return text.length > 80 ? `${text.slice(0, 77)}…` : text;
}
