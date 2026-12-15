// Is a turn's answer a harness limit notice, and nothing else? When a limit
// stops a turn, the harness (Claude Code, Codex) may print its notice as the
// turn's whole answer: "You've hit your limit · resets 6pm",
// "Claude AI usage limit reached|1794441600". An ordinary answer that merely
// mentions a limit ("Added a 'Weekly limit reached' banner", "Weekly limit
// reached. Fixed.") must never count: it would hand the task to the other
// agent and drop the answer.
//
// The whole trimmed answer has to read:
//
//   [who] limit-phrase { separator (reset | hint | limit-phrase) } [. or !]
//
//   who:          Claude AI | Claude | Codex | You've | You have | You're | You are
//                 (a straight or curly apostrophe)
//   limit-phrase: [Opus | Sonnet] (usage | session | weekly | N-hour) limit reached
//                 | (your) spend/usage/session/weekly/N-hour limit was reached
//                 | hit your [Opus | Sonnet] [usage | session | weekly | N-hour] limit
//                 | out of (extra) usage | out of credits
//                 | (your) limit will reset [at | on | in] [time]
//   separator:    · ∙ | , ; : . or a dash, or just whitespace
//   reset:        (your limit | it) (will) reset(s) [at | on | in] time
//                 | [or] (please) try again [at | in | after] time
//                 | wait(ing) for (the) reset
//                 | a Unix timestamp (9 to 13 digits)
//   hint:         Claude Code's "/upgrade [to increase your usage limit]"
//                 | Codex CLI's "Upgrade to Pro|Plus [to continue using Codex] (URL)"
//                 | Codex CLI's "visit URL to purchase more credits"
//   time:         words a time is made of only: numbers and clock times (6pm, 18:40, 3am),
//                 month and day names, today/tomorrow/tonight/later/soon, at/on/in/and,
//                 hours/minutes/days, UTC/GMT (also UTC+2, GMT-5) and similar zones,
//                 an IANA zone (Europe/Berlin)

/** A notice is a line or two; anything longer is an answer. */
const MAX_NOTICE_LENGTH = 400;

const WHO = /(?:claude ai|claude|codex|you['’]ve|you have|you['’]re|you are)\s+/iy;

const HOURS = String.raw`(?:\d+|five)-hour`;
/** A model-only limit: "Opus weekly limit reached". */
const MODEL = String.raw`(?:(?:opus|sonnet) )?`;
const LIMIT_PHRASES = [
  new RegExp(String.raw`${MODEL}(?:usage|session|weekly|${HOURS}) limit reached`, "iy"),
  new RegExp(String.raw`(?:your )?(?:spend|usage|session|weekly|${HOURS}) limit (?:was|has been) reached`, "iy"),
  new RegExp(String.raw`hit your ${MODEL}(?:(?:usage|session|weekly|${HOURS}) )?limit`, "iy"),
  /out of (?:extra )?usage/iy,
  /out of credits/iy,
];
/** "Your limit will reset at 5pm" is a notice on its own (an original wording). */
const WILL_RESET = /(?:your )?limit will reset(?:\s+(?:at|on|in))?/iy;

const RESETS = [
  /(?:(?:your limit|the limit|it)\s+)?(?:will\s+)?resets?(?:\s+(?:at|on|in))?/iy,
  /(?:or\s+)?(?:please\s+)?try again(?:\s+(?:at|in|after))?/iy,
];
/** What the harness adds to its notice: Claude Code's /upgrade, the Codex CLI's upgrade and credits links. */
const URL = String.raw`https?://[^\s()]+`;
const HINTS = [
  /\/upgrade(?: to increase your usage limit)?/iy,
  new RegExp(String.raw`upgrade to (?:pro|plus)(?: to continue using codex)? \(${URL}\)`, "iy"),
  new RegExp(String.raw`visit ${URL} to purchase more credits`, "iy"),
];
const WAIT_FOR_RESET = /wait(?:ing)? for (?:the )?reset/iy;
const TIMESTAMP = /\d{9,13}(?!\d)/y;

const SEPARATOR = /\s*(?:[·∙|,;:.]|[-–—])\s*|\s+/y;
const END = /\s*[.!]?\s*$/y;

const TIME_WORD =
  /^(?:\d{1,4}(?:[:.]\d{2})?(?:am|pm|a\.m\.|p\.m\.|h|m|s)?|\d{1,2}(?:st|nd|rd|th)|am|pm|a\.m\.|p\.m\.|today|tomorrow|tonight|later|soon|at|on|in|and|hours?|hrs?|minutes?|mins?|seconds?|secs?|days?|weeks?|(?:jan|feb|mar|apr|may|jun|jul|aug|sep|sept|oct|nov|dec)[a-z]*\.?|(?:mon|tue|tues|wed|thu|thur|thurs|fri|sat|sun)[a-z]*\.?|(?:utc|gmt)(?:[+\-−]\d{1,2}(?::?\d{2})?)?|pst|pdt|mst|mdt|cst|cdt|est|edt|bst|cet|cest|ist|jst|aest|[a-z_]+\/[a-z_]+(?:\/[a-z_]+)?)$/i;

/** Match `pattern` (sticky) at `at`; the index after it, or null. */
function take(pattern: RegExp, text: string, at: number): number | null {
  pattern.lastIndex = at;
  const match = pattern.exec(text);
  return match === null ? null : at + match[0].length;
}

function takeAny(patterns: readonly RegExp[], text: string, at: number): number | null {
  for (const pattern of patterns) {
    const end = take(pattern, text, at);
    if (end !== null) return end;
  }
  return null;
}

/**
 * The time after "resets" or "try again in": the longest run of time words
 * from `at` (at least one). A comma continues it ("Dec 16, 3am"); a full stop
 * ends it, so in "resets 6pm. Fixed the bug." the time is "6pm" and "Fixed the
 * bug." has to parse on its own (it doesn't).
 */
function takeTime(text: string, at: number): number | null {
  const word = /\s*(\S+)/y;
  let end: number | null = null;
  let position = at;
  for (;;) {
    word.lastIndex = position;
    const match = word.exec(text);
    if (match === null) return end;
    const raw = match[1]!;
    const start = position + match[0].length - raw.length;
    const core = /^[ap]\.m\.$/i.test(raw) ? raw : raw.replace(/[,.!]+$/, "");
    const token = core.replace(/^\(/, "").replace(/\)$/, "");
    if (token === "" || !TIME_WORD.test(token)) return end;
    end = start + core.length;
    if (core.length < raw.length && raw[core.length] !== ",") return end;
    position = start + raw.length;
  }
}

/** A limit phrase at `at` (with "limit will reset" taking an optional time); the index after it. */
function takeLimitPhrase(text: string, at: number): number | null {
  const phrase = takeAny(LIMIT_PHRASES, text, at);
  if (phrase !== null) return phrase;
  const willReset = take(WILL_RESET, text, at);
  if (willReset === null) return null;
  return takeTime(text, willReset) ?? willReset;
}

/** Reset text at `at`: "resets 6pm", "try again in 2 hours", "waiting for reset", a timestamp. */
function takeReset(text: string, at: number): number | null {
  const lead = takeAny(RESETS, text, at);
  if (lead !== null) return takeTime(text, lead);
  return take(WAIT_FOR_RESET, text, at) ?? take(TIMESTAMP, text, at);
}

/** Does the whole answer read as a harness limit notice (see the grammar above)? */
export function isHarnessLimitNotice(answer: string | null | undefined): boolean {
  const text = (answer ?? "").trim();
  if (text === "" || text.length >= MAX_NOTICE_LENGTH) return false;
  let at = take(WHO, text, 0) ?? 0;
  const first = takeLimitPhrase(text, at);
  if (first === null) return false;
  at = first;
  for (;;) {
    if (take(END, text, at) !== null) return true;
    const gap = take(SEPARATOR, text, at);
    if (gap === null) return false;
    const next = takeReset(text, gap) ?? takeAny(HINTS, text, gap) ?? takeLimitPhrase(text, take(WHO, text, gap) ?? gap);
    if (next === null) return false;
    at = next;
  }
}
