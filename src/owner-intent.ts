// What the owner's own chat message asks for, read strictly (docs/team/SPEC.md
// §5.12). Two questions only: does it turn auto-ship on (or resume it), and
// does it explicitly tell Harbormaster to ship this one item. Not word
// matching: after folding Unicode apostrophes, quotes, dashes and spaces to
// ASCII, the whole message must be one complete affirmative command from a
// small grammar ("Turn on auto-ship", "Resume auto-ship for this project",
// "Ship it", "LGTM, ship t_ab12cd34"). A command found inside a longer
// sentence ("Explain how to turn on auto-ship"), a question, an explanation
// request, a condition, any negation, a quotation, reported speech or a relay
// is no. When in doubt, no.

export type Intent = "auto" | "ship";

export type IntentCheck = { ok: true; command: string } | { ok: false; reason: string };

/** The item a ship command may name: the task's id and title, and its base branch. */
export interface ShipItem {
  id: string;
  title: string;
  baseBranch: string | null;
}

/**
 * Unicode folded to plain ASCII where it matters (NFKC first, so full-width
 * letters read as letters): zero-width and soft-hyphen characters removed,
 * curly, prime and modifier apostrophes to ', curly, low, prime and angle
 * quotes to ", every dash and minus to -, odd spaces to a space, whitespace
 * collapsed.
 */
export function normalizeIntent(text: string): string {
  return text
    .normalize("NFKC")
    .replace(/[\u200B-\u200D\u2060\uFEFF\u00AD]/g, "")
    .replace(/[\u2018\u2019\u201A\u201B\u2032\u2035\u02BC\u02BB\u02B9\u00B4\uFF07]/g, "'")
    .replace(/[\u201C\u201D\u201E\u201F\u2033\u2036\u00AB\u00BB\u2039\u203A\u301D\u301E\uFF02]/g, '"')
    .replace(/[\u2010-\u2015\u2212\u2043\uFE58\uFE63\uFF0D]/g, "-")
    .replace(/[\u00A0\u2000-\u200A\u202F\u205F\u3000]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

// Refusals with a reason the owner can act on, checked before the grammar,
// as whole words on the normalized lowercase text.
const NEGATION = /\b(no|not|don'?t|dont|doesn'?t|didn'?t|never|stop|cancel|pause|disable|off|without|wait|hold|isn'?t|aren'?t|won'?t|wouldn'?t|shouldn'?t|can'?t|cannot|couldn'?t|nope|nah|undo|revert|instead|rather|neither|nor|avoid|refrain|skip)\b|n't\b/;
const QUESTION = /\?|^(should|shall|can|could|would|will|do|does|did|is|are|was|were|may|might|must)\b/;
const EXPLAIN = /\b(explain|explained|explaining|how|what|why|when|where|which|who|whom|whose|whether|describe|tell me|show me|walk me|wondering|curious|meaning|means|mean)\b/;
const MODAL = /\b(can|could|should|would|shall|might|may|must|ought)\b/;
const CONDITION = /\b(if|unless|maybe|perhaps|later|tomorrow|once|after|before|until|till|whenever|probably|possibly|eventually|someday|soon|next|in case|assuming|provided)\b/;
const REPORTED = /\b(said|says|say|wrote|writes|asked|asks|suggest(s|ed)?|recommend(s|ed)?|propos(e|es|ed)|claim(s|ed)?|according|quot(e|es|ed|ing)|replied|replies|told|tells|reported|reports|mentioned|mentions)\b/;
const RELAY = /^\[(team|boat|bb message)/;
/** Any quote mark, backtick or "> " line, or a 'single-quoted' phrase. */
const QUOTED = /["`]|(^|\n)\s*>|(^|[\s(\[])'[^'\n]*'(?=$|[\s.,!?;:)\]])/;

// The grammar: whole-message patterns on the normalized lowercase text,
// without its trailing . or !.
const OPENER = "(?:(?:ok|okay|yes|yep|yeah|alright|all right|sure|great|good|perfect|nice|thanks|lgtm|looks good|approved)(?:[,.!] ?| ))?";
const PLEASE = "(?:please )?";
const THANKS = "(?:(?:,|[.!]) ?(?:thanks|thank you|cheers))?";
const AUTO_TERM = "(?:auto-?ship(?:ping)?|auto ship(?:ping)?|auto-?delivery|auto delivery)";
const AUTO_SCOPE = "(?: (?:for|in|on) (?:this|the) (?:project|repo|repository|chat)| here)?";
const AUTO_TAIL = "(?: (?:now|again|from now on))?(?:,? please)?";
const AUTO_COMMAND = [
  `(?:turn|switch) on ${AUTO_TERM}`,
  `(?:turn|switch) ${AUTO_TERM} (?:back )?on`,
  `(?:enable|re-?enable|activate|start|restart|resume|unpause) ${AUTO_TERM}`,
].join("|");
const AUTO_GRAMMAR = new RegExp(`^${OPENER}${PLEASE}(?:${AUTO_COMMAND})${AUTO_SCOPE}${AUTO_TAIL}${THANKS}$`);

const escape = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const titleOf = (item: ShipItem) => normalizeIntent(item.title).toLowerCase().replace(/[.!]+$/, "");

function shipGrammar(item: ShipItem): RegExp {
  const title = titleOf(item);
  const named = [escape(item.id.toLowerCase()), title.length >= 3 ? escape(title) : null].filter(Boolean).join("|");
  const object = `(?: (?:it|this|that|this one|that one|this task|that task|the task|task (?:${named})|${named}))?`;
  const base = item.baseBranch ? `|${escape(item.baseBranch.toLowerCase())}` : "";
  const target = `(?: (?:to|into|onto) (?:main|master${base}|the base(?: branch)?))?`;
  return new RegExp(`^${OPENER}${PLEASE}(?:go ahead and )?(?:ship|push|merge|land)${object}${target}(?: now)?(?:,? please)?${THANKS}$`);
}

/** Does the ship command name the item itself (its id or title), not just "it"? */
export function namesItem(command: string, item: ShipItem): boolean {
  const text = normalizeIntent(command).toLowerCase();
  const title = titleOf(item);
  return text.includes(item.id.toLowerCase()) || (title.length >= 3 && text.includes(title));
}

/**
 * Is `message` exactly one complete, affirmative command for `intent`? For
 * ship, `item` is the task it must be about: the command may say "it" or
 * "this", or name the task by its id or title, and nothing else.
 */
export function affirmative(message: string, intent: Intent, item?: ShipItem): IntentCheck {
  const text = normalizeIntent(message);
  if (text === "") return { ok: false, reason: "the message is empty" };
  const lower = text.toLowerCase();
  if (RELAY.test(lower)) return { ok: false, reason: "it's a relayed message, not the owner's own" };
  if (QUOTED.test(message) || QUOTED.test(text)) return { ok: false, reason: "it quotes something (quote marks, code or a \"> \" line), so it isn't plainly the owner's own command" };
  if (NEGATION.test(lower)) return { ok: false, reason: "it says not to, or to stop" };
  if (QUESTION.test(lower) || EXPLAIN.test(lower)) return { ok: false, reason: "it asks a question or for an explanation rather than giving the command" };
  if (MODAL.test(lower)) return { ok: false, reason: "it says what could or should happen rather than giving the command" };
  if (CONDITION.test(lower)) return { ok: false, reason: "it's conditional or for later" };
  if (REPORTED.test(lower)) return { ok: false, reason: "it reports what someone else said rather than giving the command" };
  const bare = lower.replace(/[.!]+$/, "").trim();
  if (intent === "ship" && !item) return { ok: false, reason: "there's no item to ship" };
  const grammar = intent === "auto" ? AUTO_GRAMMAR : shipGrammar(item!);
  if (!grammar.test(bare))
    return {
      ok: false,
      reason: intent === "auto"
        ? "the whole message must be the command itself, like \"Turn on auto-ship\" or \"Resume auto-ship\""
        : `the whole message must be the command to ship it, like "Ship it" or "Ship ${item!.id}"`,
    };
  return { ok: true, command: text };
}
