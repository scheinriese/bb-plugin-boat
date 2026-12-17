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

/**
 * ok: the whole message is the command. For ship, `namesId` says whether it
 * names the task by its id ("Ship t_ab12cd34"), the only way to say which
 * task when more than one could be meant; "it" or "this" don't.
 */
export type IntentCheck = { ok: true; command: string; namesId: boolean } | { ok: false; reason: string };

/**
 * The item a ship command is about: the task's id (the only name a command
 * may use for it) and the base branches it ships to (one per repo). Not its
 * title: a title can read as part of the command ("To main", "Fix login to
 * main") and swallow the branch it names.
 */
export interface ShipItem {
  id: string;
  bases: readonly string[];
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

// The grammar: whole-message patterns on the normalized text, without its
// trailing . or ! (auto: lowercased; ship: case-insensitive, so a branch keeps its case).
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

/**
 * Why `message` (and `text`, its normalized form) isn't plainly the owner's
 * own affirmative command, or null. Both grammars refuse these first.
 */
function refusal(message: string, text: string): string | null {
  const lower = text.toLowerCase();
  // Whose message it is comes from bb's record of the turn; this is about what it says.
  if (RELAY.test(lower)) return "it carries a relayed message (a Team, Harbormaster or bb label), and only a command in the owner's own words counts";
  if (QUOTED.test(message) || QUOTED.test(text)) return "it quotes something (quote marks, code or a \"> \" line), so it isn't plainly the owner's own command";
  if (NEGATION.test(lower)) return "it says not to, or to stop";
  if (QUESTION.test(lower) || EXPLAIN.test(lower)) return "it asks a question or for an explanation rather than giving the command";
  if (MODAL.test(lower)) return "it says what could or should happen rather than giving the command";
  if (CONDITION.test(lower)) return "it's conditional or for later";
  if (REPORTED.test(lower)) return "it reports what someone else said rather than giving the command";
  return null;
}

// The object and target are captured, then checked against the item: the
// object is "it" (or this, that, the task) or the task's id, and a target
// names the branch the task actually ships to ("the base" always does). Run
// case-insensitively on the text as written, so the branch keeps its case.
function shipGrammar(item: ShipItem): RegExp {
  const id = escape(item.id);
  const object = `(?: (?<object>it|this|that|this one|that one|this task|that task|the task|task ${id}|${id}))?`;
  const target = `(?: (?:to|into|onto) (?<target>the base(?: branch)?|[a-z0-9][a-z0-9._/-]*))?`;
  return new RegExp(`^${OPENER}${PLEASE}(?:go ahead and )?(?:ship|push|merge|land)${object}${target}(?: now)?(?:,? please)?${THANKS}$`, "i");
}

/** Why a ship command's target isn't where this item ships, or null if it is (or it names none). Branch names compare as git does: case and all. */
function wrongTarget(target: string | undefined, item: ShipItem): string | null {
  if (target === undefined || /^the base( branch)?$/i.test(target)) return null;
  const bases = [...new Set(item.bases)];
  if (bases.length === 1 && bases[0] === target) return null;
  return bases.length === 0
    ? `it says to ship to ${target}, but ${item.id}'s base branch isn't known; say "Ship ${item.id}" without a branch`
    : bases.length === 1
      ? `it says to ship to ${target}, but ${item.id} ships to ${bases[0]}`
      : `it says to ship to ${target}, but ${item.id} ships to ${bases.join(", ")}; say "Ship ${item.id}" without a branch`;
}

/**
 * Is `message` exactly one complete, affirmative command for `intent`? For
 * ship, `item` is the task it must be about: the command may say "it" or
 * "this", or name the task by its id, and nothing else.
 */
export function affirmative(message: string, intent: Intent, item?: ShipItem): IntentCheck {
  const text = normalizeIntent(message);
  if (text === "") return { ok: false, reason: "the message is empty" };
  const refused = refusal(message, text);
  if (refused) return { ok: false, reason: refused };
  const lower = text.toLowerCase();
  const bare = lower.replace(/[.!]+$/, "").trim();
  if (intent === "auto") {
    if (!AUTO_GRAMMAR.test(bare)) return { ok: false, reason: "the whole message must be the command itself, like \"Turn on auto-ship\" or \"Resume auto-ship\"" };
    return { ok: true, command: text, namesId: false };
  }
  if (!item) return { ok: false, reason: "there's no item to ship" };
  const match = shipGrammar(item).exec(text.replace(/[.!]+$/, "").trim());
  if (!match) return { ok: false, reason: `the whole message must be the command to ship it, like "Ship it" or "Ship ${item.id}"` };
  const wrong = wrongTarget(match.groups?.target, item);
  if (wrong) return { ok: false, reason: wrong };
  const object = match.groups?.object?.replace(/^task /i, "").toLowerCase() ?? null;
  return { ok: true, command: text, namesId: object === item.id.toLowerCase() };
}

// ---------------------------------------------------------------- the chief's chat
//
// The owner's own words in the chief's home chat (docs/team/SPEC.md §5.13):
// the same folding and refusals, then a grammar in which the command names
// what it approves: tasks and asks by their ids, projects by id or name, or
// "all ready" / "everything that's reviewed" for every task that is ready
// with an approving review at its current head. "It" or "this" names nothing
// here: the chief's chat has no one report in question. A risky ask (money,
// messages to people, personal uploads, deletions, full access on the Mac)
// counts only when the command also names what it is ("Approve the spend
// k_…"), and nothing approves more than one ask at a time. There's no
// command to throw work away here: that's only in the task's lead chat.

/** A project as the owner may name it in the chief's chat: its id or its whole name, any case. */
export interface NamedProject {
  id: string;
  name: string;
}

/**
 * What a call in the chief's chat needs the owner's words to cover
 * (src/team/chief-consent.ts reads the items; never the agent's words).
 */
export type ChiefItem =
  /** Ship (or merge) these tasks: the command names each by its id. */
  | { kind: "ship"; tasks: readonly ShipItem[] }
  /** Everything ready with an approving review at its head: everywhere (project null) or in one project. */
  | { kind: "ship-ready"; project: NamedProject | null; known: readonly NamedProject[] }
  /**
   * One ask and one of its options. `sole`: the only option that answers it,
   * so "Approve k_…" picks it. `actionClass`: its scope's class, if any.
   */
  | { kind: "answer"; askId: string; option: { id: string; label: string }; sole: boolean; actionClass: string | null }
  /** Turn auto-ship on for these projects, or every project ("all"). */
  | { kind: "auto"; projects: readonly NamedProject[] | "all"; known: readonly NamedProject[] }
  /** Apply the checks proposed for this project (src/check-proposals.ts): the command names it. */
  | { kind: "checks"; project: NamedProject; known: readonly NamedProject[] };

export type ChiefCheck = { ok: true; command: string } | { ok: false; reason: string };

/**
 * The words a risky ask's command must use to name what it approves, by
 * action class (Team's risky classes, src/team/engine.ts). Any other class,
 * or no scope, needs none.
 */
export const RISKY_CLASS_WORDS: Readonly<Record<string, readonly string[]>> = {
  spend: ["spend", "spending", "payment", "purchase", "cost"],
  "external-send": ["send", "message", "email", "post"],
  "submit-personal": ["submission", "upload", "application"],
  destroy: ["deletion", "delete"],
  "local-full-access": ["full access"],
};
/** Plain nouns a command may put before an ask's id ("Approve the ask k_…"). */
const ASK_NOUNS = ["ask", "request", "approval", "ship"];

const TASK_ID = "t_[a-z0-9][a-z0-9_-]*";
const ASK_ID = "k_[a-z0-9][a-z0-9_-]*";
const TAIL = `(?: now)?(?:,? please)?${THANKS}`;
const list = (one: string) => `${one}(?:(?:,| and|, and) ${one})*`;
const SHIP_VERB = "(?:go ahead and )?(?:ship|push|merge|land)";
const SHIP_IDS = new RegExp(
  `^${OPENER}${PLEASE}${SHIP_VERB}(?: (?:the )?tasks?)? (?<ids>${list(`(?:task )?${TASK_ID}`)})(?: (?:to|into|onto) (?<target>(?:the|their|its) bases?(?: branch(?:es)?)?|[a-z0-9][a-z0-9._/-]*))?${TAIL}$`,
  "i",
);
const READY_WORD = "(?:ready|reviewed|approved)";
const READY = `(?:all|everything)(?: (?:the|of the))?(?: (?:work|tasks?|changes))?(?: that(?:'s|'s been| is| are| was| were| has been| have been)?)? ${READY_WORD}(?: and ${READY_WORD})?(?: (?:work|tasks?|changes))?`;
const SHIP_READY = new RegExp(`^${OPENER}${PLEASE}${SHIP_VERB} ${READY}(?: (?:in|for|from|of) (?:the )?(?:project )?(?<project>.+?)(?: project)?)?${TAIL}$`, "i");
const APPROVE_VERB = "(?:approve|confirm|accept|ok|okay|yes to|go ahead with)";
const askNoun = () => {
  const words = [...new Set([...Object.values(RISKY_CLASS_WORDS).flat(), ...ASK_NOUNS])].sort((a, b) => b.length - a.length);
  return `(?<noun>${words.map(escape).join("|")})`;
};
const ASK_APPROVE = new RegExp(`^${OPENER}${PLEASE}${APPROVE_VERB} (?:the )?(?:${askNoun()} )?(?:ask )?(?<id>${ASK_ID})${TAIL}$`, "i");
const ASK_ANSWER = new RegExp(`^${OPENER}${PLEASE}(?:answer|reply to) (?:the )?(?:ask )?(?<id>${ASK_ID})(?: with|:) (?<label>.+?)${TAIL}$`, "i");
const ASK_CHOOSE = new RegExp(`^${OPENER}${PLEASE}(?:go with|choose|pick) (?<label>.+?) (?:for|on) (?:the )?(?:ask )?(?<id>${ASK_ID})${TAIL}$`, "i");
const AUTO_EVERY = "(?:for|on|in|across) (?:all|every|each)(?: of)?(?: (?:the|my))? projects?|everywhere";
const CHIEF_AUTO = new RegExp(`^${OPENER}${PLEASE}(?:${AUTO_COMMAND})(?: (?<every>${AUTO_EVERY})| (?:for|on|in) (?:the )?(?:projects? )?(?<names>.+?)(?: projects?)?)${AUTO_TAIL}${THANKS}$`);

const CHECKS_APPROVE = new RegExp(`^${OPENER}${PLEASE}${APPROVE_VERB} (?:the )?(?:new )?checks (?:for|on|of) (?:the )?(?:project )?(?<project>.+?)(?: project)?${TAIL}$`, "i");

const plain = (text: string) => normalizeIntent(text).toLowerCase().replace(/[.!]+$/, "").trim();
const idsIn = (text: string, pattern: string) => [...text.matchAll(new RegExp(pattern, "gi"))].map((match) => match[0].toLowerCase());

/** The one project `text` names, by id or whole name; null if none or several do. */
function oneProject(text: string, known: readonly NamedProject[]): NamedProject | null {
  const said = plain(text);
  const found = known.filter((project) => plain(project.id) === said || plain(project.name) === said);
  return found.length === 1 ? found[0]! : null;
}

/**
 * The projects `text` names, joined by ", " or " and ": each by id or whole
 * name. Null if any part isn't exactly one known project.
 */
export function projectList(text: string, known: readonly NamedProject[]): NamedProject[] | null {
  const said = plain(text);
  const whole = oneProject(said, known);
  if (whole) return [whole];
  const names = known.flatMap((project) => [project.id, project.name].map((name) => ({ project, name: plain(name) }))).sort((a, b) => b.name.length - a.name.length);
  for (const { project, name } of names) {
    if (name === "" || !said.startsWith(name)) continue;
    const rest = said.slice(name.length);
    const separator = /^(?:, and |, | and )/.exec(rest);
    if (!separator) continue;
    const more = projectList(rest.slice(separator[0].length), known);
    if (more && oneProject(name, known)?.id === project.id) return [project, ...more.filter((other) => other.id !== project.id)];
  }
  return null;
}

/**
 * Is `message` exactly one complete, affirmative command, said in the chief's
 * chat, that names `item`? The words decide what's covered: a call for
 * anything the command doesn't name is refused.
 */
export function chiefAffirmative(message: string, item: ChiefItem): ChiefCheck {
  const text = normalizeIntent(message);
  if (text === "") return { ok: false, reason: "the message is empty" };
  const refused = refusal(message, text);
  if (refused) return { ok: false, reason: refused };
  const bare = text.replace(/[.!]+$/, "").trim();
  const yes: ChiefCheck = { ok: true, command: text };
  switch (item.kind) {
    case "ship": {
      const ids = item.tasks.map((task) => task.id);
      const match = SHIP_IDS.exec(bare);
      if (!match) return { ok: false, reason: `the whole message must be the command to ship and name what it ships, like "Ship ${ids.join(" and ")}" or "Ship everything that's reviewed"` };
      const named = idsIn(match.groups!.ids!, TASK_ID);
      const missing = ids.filter((id) => !named.includes(id.toLowerCase()));
      if (missing.length) return { ok: false, reason: `it doesn't name ${missing.join(", ")}: in the chief's chat a ship covers only the tasks the command names by id` };
      const target = match.groups?.target;
      if (target !== undefined && !/^(the|their|its) base/i.test(target))
        for (const task of item.tasks) {
          const wrong = wrongTarget(target, task);
          if (wrong) return { ok: false, reason: wrong };
        }
      return yes;
    }
    case "ship-ready": {
      const match = SHIP_READY.exec(bare);
      if (!match) return { ok: false, reason: "the whole message must be the command, like \"Ship everything that's reviewed\" or \"Ship all ready\"" };
      const said = match.groups?.project;
      if (said === undefined) return yes;
      const project = oneProject(said, item.known);
      if (!project) return { ok: false, reason: `it names a project Harbormaster doesn't know (${said.slice(0, 80)}); say its name or id exactly` };
      if (item.project?.id !== project.id) return { ok: false, reason: `it covers only ${project.name}'s ready work` };
      return yes;
    }
    case "answer": {
      const risky = item.actionClass !== null ? (RISKY_CLASS_WORDS[item.actionClass] ?? null) : null;
      const approve = ASK_APPROVE.exec(bare);
      const labelled = approve ? null : (ASK_ANSWER.exec(bare) ?? ASK_CHOOSE.exec(bare));
      const match = approve ?? labelled;
      if (!match) return { ok: false, reason: `the whole message must be the command and name the ask by its id, like "Approve ${item.askId}"${risky ? ` (for this one, "Approve the ${risky[0]} ${item.askId}")` : ""}` };
      if (match.groups!.id!.toLowerCase() !== item.askId.toLowerCase()) return { ok: false, reason: `it names ${match.groups!.id}, not ${item.askId}` };
      const noun = approve?.groups?.noun?.toLowerCase();
      if (risky && !(noun && risky.includes(noun)))
        return { ok: false, reason: `${item.askId} is a ${item.actionClass} ask, which the chief's chat approves only when the command says so: "Approve the ${risky[0]} ${item.askId}"` };
      if (noun && !risky && !ASK_NOUNS.includes(noun)) return { ok: false, reason: `it calls ${item.askId} a ${noun}, but it isn't one` };
      if (approve) {
        const approving = item.sole || /^approve$/i.test(item.option.id) || /^(approve|approved|yes|confirm|accept|ok)$/i.test(plain(item.option.label));
        return approving ? yes : { ok: false, reason: `"Approve" doesn't say which of ${item.askId}'s options; say "Answer ${item.askId} with ${item.option.label}"` };
      }
      return plain(labelled!.groups!.label!) === plain(item.option.label) ? yes : { ok: false, reason: `it chooses "${labelled!.groups!.label!.slice(0, 80)}", not "${item.option.label}"` };
    }
    case "auto": {
      const match = CHIEF_AUTO.exec(bare.toLowerCase());
      if (!match) return { ok: false, reason: "the whole message must be the command and say which projects, like \"Turn on auto-ship for all projects\" or \"Turn on auto-ship for <project>\"" };
      if (match.groups?.every !== undefined) return yes;
      const named = projectList(match.groups?.names ?? "", item.known);
      if (!named) return { ok: false, reason: `it names a project Harbormaster doesn't know (${(match.groups?.names ?? "").slice(0, 80)}); say each project's name or id exactly, or "all projects"` };
      if (item.projects === "all") return { ok: false, reason: `it names ${named.map((project) => project.name).join(", ")}, not every project` };
      const missing = item.projects.filter((project) => !named.some((other) => other.id === project.id));
      return missing.length ? { ok: false, reason: `it doesn't name ${missing.map((project) => project.name).join(", ")}` } : yes;
    }
    case "checks": {
      const match = CHECKS_APPROVE.exec(bare);
      if (!match) return { ok: false, reason: `the whole message must be the command and name the project, like "Approve checks for ${item.project.name}"` };
      const project = oneProject(match.groups!.project!, item.known);
      if (!project) return { ok: false, reason: `it names a project Harbormaster doesn't know (${match.groups!.project!.slice(0, 80)}); say its name or id exactly` };
      if (project.id !== item.project.id) return { ok: false, reason: `it approves ${project.name}'s checks, not ${item.project.name}'s` };
      return yes;
    }
  }
}
