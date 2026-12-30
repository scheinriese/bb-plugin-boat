// Pure rules for the ask surfaces beside a chat's composer (HANDOFF §3.4–3.6,
// §3.8, §3.9 and §6). No React and no SDK, so they can be tested directly.
import {
  CLEAR_ALL_MAX,
  askConfirmLabel,
  isMergeAsk,
  isShipScopeAsk,
  optionLabel,
  type Ask,
  type Grant,
  type Member,
  type TeamState,
  type YourMoveItem,
} from "../contract-team.ts";
import { needsReconfirm } from "../contract-consent.ts";

/** The tray shows the first three rows, and every due one; Show all goes to Today. */
export const TRAY_VISIBLE = 3;
/** Older than this with no due date: folded under Older, never at the top. */
export const OLDER_MS = 7 * 24 * 3_600_000;
/** Recently retired lists a week. */
export const RETIRED_SHOWN_MS = 7 * 24 * 3_600_000;
/** A receipt stays on the surface for 10 s, then the row collapses. */
export const RECEIPT_MS = 10_000;

let clock = () => Date.now();
/** Read the clock the surfaces use; fixtures replay a fixed moment. */
export const teamClock = () => clock();
/** Test and fixture hook: pin the clock the ask surfaces read. */
export function setTeamClock(next: (() => number) | null) {
  clock = next ?? (() => Date.now());
}

const LIVE = new Set<Ask["state"]>(["open", "confirming", "verifying"]);
export const isLiveAsk = (ask: Ask) => LIVE.has(ask.state);
export const isSendAsk = (ask: Ask) =>
  ["external-send", "submit-personal"].includes(ask.scope?.actionClass ?? "");
/** A ship ask, whether or not it names its task in taskId too: it ships through its own confirm. */
export const isShipAsk = (ask: Ask) => isShipScopeAsk(ask);
/**
 * A held action: a confirmed send, a ship under a grant or a merge from a
 * Team ask, waiting out its 30 s. The hold remains cancellable until the
 * engine claims it, even if late. A grant without the owner's consent record
 * never runs (team_grant_use refuses it), so that row offers "Confirm again
 * in bb" instead of a countdown.
 */
export function isHeldSend(ask: Ask, grants: readonly Grant[]): boolean {
  if (!ask.after.heldUntil || needsReconfirm(ask, grants)) return false;
  if (isMergeAsk(ask)) return ask.state === "confirming";
  // A standing grant may have shipped before, so an earlier ranAt doesn't end this hold.
  if (isShipAsk(ask)) return ask.state === "answered" || ask.state === "verifying";
  return ask.state === "answered" && !ask.after.ranAt;
}
/** The countdown's words: "Sending", "Shipping" or "Merging in N s". */
export const heldVerb = (ask: Ask) =>
  isMergeAsk(ask) ? "Merging" : isShipAsk(ask) ? "Shipping" : "Sending";
/**
 * A slow merge or a held send gets its receipt window when the outcome
 * arrives, and an approved action that failed after using it when it failed.
 */
export const receiptAt = (ask: Ask) =>
  (isMergeAsk(ask) || isSendAsk(ask)) && ask.after.ranAt
    ? ask.after.ranAt
    : !ask.after.ranAt && ask.after.failure
    ? ask.after.failure.at
    : ask.answer?.at;
export const receiptExpiresAt = (ask: Ask) =>
  ask.state === "answered" && ask.answer
    ? Date.parse(receiptAt(ask)!) + RECEIPT_MS
    : NaN;
export const showsReceipt = (ask: Ask, now: number) => now < receiptExpiresAt(ask);
export const heldSeconds = (ask: Ask, now: number, grants: readonly Grant[]) =>
  isHeldSend(ask, grants)
    ? Math.max(0, Math.ceil((Date.parse(ask.after.heldUntil!) - now) / 1000))
    : 0;
export const isOverdue = (ask: Ask, now: number) =>
  isLiveAsk(ask) && !!ask.due && Date.parse(ask.due) <= now;

/**
 * How urgent an ask is, for the tray, the strip, the Next line and Today:
 * 0 it has a due time; 1 reviewed work ready to ship or merge (a ship ask, a
 * Review ask); 2 a decision or anything else; 3 housekeeping (the "Ship or
 * let go" warning before boat deletes a stopped sandbox), folded under Cleanup.
 */
export function askTier(ask: Ask, housekeeping = false): 0 | 1 | 2 | 3 {
  if (ask.due) return 0;
  if (housekeeping) return 3;
  if (isShipAsk(ask) || (isMergeAsk(ask) && ask.verb === "Review")) return 1;
  return 2;
}
/** Waiting longer than OLDER_MS with no due time. */
export const isOlder = (item: { at: string; due?: string | null }, now: number) =>
  !item.due && now - Date.parse(item.at) > OLDER_MS;
/** The asks Your move marks as housekeeping (the server reads the warning's words). */
export const housekeepingAsks = (state: Pick<TeamState, "yourMove">) =>
  new Set((state.yourMove ?? []).flatMap((row) => (row.housekeeping && row.askId ? [row.askId] : [])));

/**
 * Tray order, the same in Today's Your move and the Next line: most urgent
 * first (askTier: due, then work ready to ship or merge, then decisions, then
 * housekeeping). Among due asks: overdue first, then the soonest. Then asks
 * waiting longer than a week sink below newer ones, then Confirm before
 * Contained, then the oldest. An ask put off with "Not now" waits below the
 * others.
 */
export function compareAsks(now: number, housekeeping: ReadonlySet<string> = new Set()) {
  const later = (a: Ask) =>
    Number(!!a.deferredUntil && Date.parse(a.deferredUntil) > now);
  const tier = (a: Ask) => askTier(a, housekeeping.has(a.id));
  const old = (a: Ask) => Number(isOlder({ at: a.createdAt, due: a.due }, now));
  return (a: Ask, b: Ask) =>
    later(a) - later(b) ||
    tier(a) - tier(b) ||
    (a.due ?? "9999").localeCompare(b.due ?? "9999") ||
    old(a) - old(b) ||
    Number(b.tier === "confirm") - Number(a.tier === "confirm") ||
    a.createdAt.localeCompare(b.createdAt);
}
export const sortAsks = (asks: Ask[], now: number, housekeeping?: ReadonlySet<string>) =>
  [...asks].sort(compareAsks(now, housekeeping));

export const chiefOf = (state: TeamState) =>
  state.members.find((m) => m.kind === "lead");

/**
 * One role per chat: the chief's home gets the tray, a chat an ask blocks gets
 * the strip, and every other chat gets nothing. Today keeps the full list on
 * its own page.
 */
export function askSurfaceRole(
  state: TeamState | undefined,
  threadId: string,
): "tray" | "strip" | null {
  if (!state?.enabled || !threadId) return null;
  if (chiefOf(state)?.homeThreadId === threadId) return "tray";
  return state.asks.some((a) => a.threadId === threadId) ? "strip" : null;
}

export interface NextLine {
  ask: Ask;
  /** Asks still open after the next one (§6.4: the real count). */
  then: number;
}
/** "Next: <title>", "· then 1 more" or "· then N more"; nothing when none is left. */
export function nextLineText(next: NextLine) {
  return next.then === 0
    ? ""
    : next.then === 1
      ? "then 1 more"
      : `then ${next.then} more`;
}

/**
 * An ask whose work is already done: every task it would ship or merge was
 * closed, merged or shipped, as the server reads Harbormaster's own task
 * records (`finishedAsks`, src/team/finished-asks.ts; tasks from before Team
 * have no board entry to go by), or the Team assignment it unblocks finished
 * (done, cancelled or expired; one that ended partial or blocked may still
 * need the answer). Team retires such asks on its side; until it has, the
 * tray and the strip leave them out, so nothing finished still asks for
 * attention. A held ship, merge or send keeps its row: its Cancel must stay
 * reachable.
 */
export function askWorkDone(
  ask: Ask,
  state: Pick<TeamState, "assignments" | "grants"> & { finishedAsks?: readonly string[] },
): boolean {
  if (isHeldSend(ask, state.grants)) return false;
  if (state.finishedAsks?.includes(ask.id)) return true;
  const unblocks = ask.assignmentId ? state.assignments.find((a) => a.id === ask.assignmentId) : undefined;
  return unblocks?.status === "closed" && ["done", "cancelled", "expired"].includes(unblocks.outcome ?? "");
}

/** Who recommends what on an ask, and why. */
export interface AskRecommendation {
  option: Ask["options"][number];
  /** The words after "because"; empty when none was given. */
  because: string;
  /** The asker, or the chief standing in for an asker that recommended nothing. */
  by: Member | undefined;
  chief: boolean;
}
/**
 * The asker's recommended option, else the one the chief recorded
 * (team_recommend), else none. None either for a ship ask whose work changed
 * after it was raised (`stale`: TeamState.staleRecommendations).
 */
export function askRecommendation(
  ask: Ask,
  members: readonly Member[],
  stale: readonly string[] = [],
): AskRecommendation | null {
  if (stale.includes(ask.id)) return null;
  const own = ask.options.find((o) => o.recommended);
  if (own)
    return { option: own, because: ask.recommendedBecause ?? "", by: members.find((m) => m.id === ask.memberId), chief: false };
  const chief = ask.chiefRecommends;
  const picked = chief ? ask.options.find((o) => o.id === chief.option) : undefined;
  return picked && chief
    ? { option: picked, because: chief.because, by: members.find((m) => m.id === chief.memberId), chief: true }
    : null;
}
/** "Recommended: Merge PR #126 into main because its review approved it"; the chief's says it's hers. */
export function recommendationText(rec: AskRecommendation): string {
  const who = rec.chief ? `Recommended by ${rec.by?.name ?? "the chief"}` : "Recommended";
  return `${who}: ${optionLabel(rec.option)}${rec.because ? ` because ${rec.because}` : ""}`;
}
/**
 * The one primary button: the recommended option. Without a recommendation,
 * the first option of an Approve, Do or Review ask (its main action), and
 * none for Decide (no option is favoured).
 */
export function primaryOptionId(ask: Ask, rec: AskRecommendation | null): string | null {
  if (rec) return rec.option.id;
  return ask.verb === "Decide" ? null : (ask.options[0]?.id ?? null);
}
/** Confirm labels from before every button said its outcome. */
const GENERIC_CONFIRM = new Set(["apply this action", "apply this project decision"]);
/**
 * The confirm button's words: the ask's own when they say an outcome, else
 * the chosen option's, which does ("Send “Ship it” to Web app lead" for an
 * adopted Harbormaster decision, whose answer goes to its lead's chat).
 */
export function confirmButtonLabel(ask: Ask, member: Member | undefined): string {
  if (!GENERIC_CONFIRM.has(ask.confirmLabel.trim().toLowerCase())) return askConfirmLabel(ask);
  const option = ask.options.find((o) => o.id === ask.answer?.option);
  if (!option) return "Confirm";
  const label = optionLabel(option);
  return ask.legacyDecisionId ? `Send “${label}” to ${member?.name ?? "its lead"}` : label;
}

export interface TrayModel {
  /** Every due ask, then more up to three rows: open asks and fresh receipts in tray order. */
  rows: Ask[];
  /** The due rows at the head of `rows`, pinned above the tray's scrolling part so they always show. */
  pinned: Ask[];
  /** Rows left out of the tray (never a due one); Show all opens Today. */
  more: number;
  /** Housekeeping asks, for the folded Cleanup group below the rows. */
  cleanup: Ask[];
  /** The Next line that follows a receipt. */
  next: NextLine | null;
  /** Confirmed sends still held, for the line at the top of the tray. */
  held: { ask: Ask; seconds: number }[];
  /** How many asks could use the owner (receipts and held sends don't count). */
  waiting: number;
  /** The most urgent ask with a recommendation, for the folded line. */
  recommended: { ask: Ask; rec: AskRecommendation } | null;
  /** Something waiting is overdue: the dot turns amber. */
  overdue: boolean;
  /** Projects' proposed checks waiting for the owner's words in the chief's chat: above the asks, to read, and counted. */
  proposals: TeamState["checkProposals"];
}
export function trayModel(state: TeamState, now: number): TrayModel | null {
  // An older approval to confirm again stays a row until it's done.
  const again = (a: Ask) => needsReconfirm(a, state.grants);
  const housekeeping = housekeepingAsks(state);
  const live = sortAsks(
    state.asks.filter((a) => (isLiveAsk(a) || again(a)) && !askWorkDone(a, state)),
    now,
    housekeeping,
  );
  const receipts = state.asks.filter((a) => showsReceipt(a, now) && !again(a));
  const held = state.asks
    .map((ask) => ({ ask, seconds: heldSeconds(ask, now, state.grants) }))
    .filter((h) => isHeldSend(h.ask, state.grants));
  // Housekeeping waits in its own folded group; a held one keeps its countdown in the rows.
  const cleanup = live.filter((a) => askTier(a, housekeeping.has(a.id)) === 3 && !isHeldSend(a, state.grants));
  // An answered row keeps its place for its receipt; the others stay put.
  const all = sortAsks([...live.filter((a) => !cleanup.includes(a)), ...receipts], now, housekeeping);
  const proposals = state.checkProposals ?? [];
  if (!all.length && !held.length && !proposals.length && !cleanup.length) return null;
  // Due asks come first (unless put off with "Not now") and are never left for Show all.
  const deferred = (a: Ask) => !!a.deferredUntil && Date.parse(a.deferredUntil) > now;
  const due = all.filter((a) => a.due && isLiveAsk(a) && !deferred(a)).length;
  const rows = all.slice(0, Math.max(TRAY_VISIBLE, due));
  // A due ask's receipt stays pinned too, so the row keeps its place for its 10 s.
  const pinned = rows.filter((a) => a.due && !deferred(a));
  const waiting = live.filter((a) => !isHeldSend(a, state.grants));
  const recommended =
    waiting
      .map((ask) => ({
        ask,
        rec: ask.state === "open" ? askRecommendation(ask, state.members, state.staleRecommendations ?? []) : null,
      }))
      .find((r): r is { ask: Ask; rec: AskRecommendation } => r.rec !== null) ?? null;
  return {
    rows,
    pinned,
    more: all.length - rows.length,
    cleanup,
    next:
      receipts.length && live.length
        ? { ask: live[0], then: live.length - 1 }
        : null,
    held,
    waiting: waiting.length + proposals.length,
    recommended,
    overdue: waiting.some((a) => isOverdue(a, now)),
    proposals,
  };
}
/** The tray's one line: "3 things could use you", or that nothing does. */
export function trayCountText(waiting: number): string {
  if (waiting === 0) return "Nothing else needs you";
  return `${waiting} ${waiting === 1 ? "thing" : "things"} could use you`;
}
/**
 * The folded line in full, for its tooltip: on screen it shows two lines at
 * most ("3 things could use you · Nora recommends: …").
 */
export function foldedSummary(waiting: number, ask: Ask, rec: AskRecommendation): string {
  const who = rec.by?.name ?? "The team";
  const because = rec.because ? ` because ${rec.because}` : "";
  return `${trayCountText(waiting)} · ${who} recommends: ${optionLabel(rec.option)}${because} (${ask.title})`;
}
/** Where a chat's tray fold is kept; the tray starts folded until the owner opens it there. */
export const trayFoldKey = (threadId: string) => `boat.team.trayFolded:${threadId}`;
/** Where a chat's tray keeps its Cleanup group's fold; folded until the owner opens it there. */
export const trayCleanupKey = (threadId: string) => `boat.team.trayCleanupFolded:${threadId}`;
/**
 * The Cleanup cards Clear all would let go of: open, with no due time, and
 * not being worked on by a Clear all already; the whole group, up to the
 * CLEAR_ALL_MAX one Clear all takes (any more stay for the next one). The
 * server checks each one again (src/team/cleanup.ts) and leaves anything
 * else as it is.
 */
export function clearAllAsks(cleanup: readonly Ask[], state: Pick<TeamState, "cleanup">): Ask[] {
  const busy = new Set(state.cleanup?.busy ?? []);
  return cleanup.filter((a) => a.state === "open" && !a.due && !!a.legacyDecisionId && !busy.has(a.id)).slice(0, CLEAR_ALL_MAX);
}
/** Clear all's one confirm: "Let go of 3 old items? Their work is archived first, so nothing is lost." */
export const clearAllQuestion = (count: number) =>
  count === 1
    ? "Let go of 1 old item? Its work is archived first, so nothing is lost."
    : `Let go of ${count} old items? Their work is archived first, so nothing is lost.`;
/** Why Clear all kept this card, for the line under it; null when it didn't. */
export const clearAllKept = (ask: Ask, state: Pick<TeamState, "cleanup">) =>
  state.cleanup?.kept.find((k) => k.askId === ask.id)?.reason ?? null;
/** The stored fold, read as the tray shows it: folded unless the owner unfolded it in this chat. */
export const trayFolded = (stored: string | null | undefined) => stored !== "0";

/** The strip: the asks that block this chat, with their receipts for 10 s. */
export function stripModel(state: TeamState, threadId: string, now: number) {
  const rows = sortAsks(
    state.asks.filter(
      (a) =>
        a.threadId === threadId &&
        (((isLiveAsk(a) || needsReconfirm(a, state.grants)) && !askWorkDone(a, state)) ||
          showsReceipt(a, now) ||
          isHeldSend(a, state.grants)),
    ),
    now,
  );
  if (!rows.length) return null;
  const live = sortAsks(state.asks.filter(isLiveAsk), now);
  const answered = rows.some((a) => !isLiveAsk(a));
  return {
    rows,
    next:
      answered && live.length
        ? ({ ask: live[0], then: live.length - 1 } satisfies NextLine)
        : null,
  };
}

/** Placeholders the engine writes when it can't say what an answer unblocks. */
const GENERIC_UNBLOCKS = new Set([
  "continuing the project work",
  "continuing this tree of work",
]);
/**
 * "<asker> · unblocks <what>": a leading verb flows into the sentence
 * ("checking the checkout fix"), names keep their capital ("Scout's job
 * search"). Null when the engine couldn't say what the answer unblocks.
 */
export function unblocksText(ask: Ask): string | null {
  const text = ask.unblocks.trim();
  if (!text || GENERIC_UNBLOCKS.has(text.toLowerCase())) return null;
  return /^[A-Z][a-z]*ing\b/.test(text) ? text[0].toLowerCase() + text.slice(1) : text;
}
/**
 * The row's 12/16 meta line. An adopted Harbormaster decision carries its own
 * context line (or its task) rather than an unblock phrase, so it reads
 * "<asker> · <line>".
 */
export function askMeta(ask: Ask, member: Member | undefined) {
  const what = unblocksText(ask);
  const who = member?.name ?? "Team";
  if (!what) return who;
  return ask.legacyDecisionId ? `${who} · ${what}` : `${who} · unblocks ${what}`;
}
/**
 * The ask's full wording, for its tooltip and accessible label: an adopted
 * decision's whole question and context line, else its title (asks Team
 * writes itself are never shortened).
 */
export function askFullText(ask: Ask) {
  return (ask.legacyDecisionId && ask.context.trim()) || ask.title;
}

/**
 * The designed H3 faces, keyed as in docs/team/design/avatars. "project" is
 * the lead box with the sidebar's folder glyph, for projects without one.
 */
export type DesignedFace =
  | "nora"
  | "iris"
  | "developer"
  | "writer"
  | "olive"
  | "scout"
  | "web"
  | "docs"
  | "project";
const SPECIALIST_FACES = new Set(["iris", "developer", "writer", "olive", "scout"]);
/** Project keys with a designed glyph (EXAMPLE-DAY: Web app is a globe, Docs site a book). */
const PROJECT_GLYPHS: Record<string, DesignedFace> = {
  web: "web",
  "web-app": "web",
  docs: "docs",
  "docs-site": "docs",
};
const projectKey = (text: string | null | undefined) =>
  (text ?? "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
/**
 * A project lead's box: the glyph of its project, found by the project it
 * leads and, failing that, by the project its name starts with, so a renamed
 * lead keeps its glyph. Other projects get the folder box.
 */
export function leadFace(member: Member): DesignedFace {
  const named = member.name.replace(/\s+(?:project\s+)?lead$/i, "");
  return (
    PROJECT_GLYPHS[projectKey(member.orchestratorProjectId)] ??
    PROJECT_GLYPHS[projectKey(named)] ??
    "project"
  );
}
/**
 * The asker's own face. The chief always wears the chief's face, whatever her
 * name; a project lead wears its project's box. Other members get a designed
 * face only when their name is that face's name; everyone else gets their own
 * initials, never someone else's face.
 */
export function designedFace(member: Member | undefined): DesignedFace | null {
  if (!member) return null;
  if (member.kind === "lead") return "nora";
  if (member.kind === "project-lead") return leadFace(member);
  const name = member.name.trim().toLowerCase();
  return SPECIALIST_FACES.has(name) ? (name as DesignedFace) : null;
}
export type AskerAvatar =
  | { kind: "face"; face: DesignedFace }
  | { kind: "initials"; initials: string; color: string }
  | { kind: "unknown" };
/**
 * What an asker wears beside an ask: their designed face, else their member
 * avatar (initials in their colour). Only an asker Team doesn't know gets the
 * neutral disc.
 */
export function askerAvatar(member: Member | undefined): AskerAvatar {
  if (!member) return { kind: "unknown" };
  const face = designedFace(member);
  return face
    ? { kind: "face", face }
    : {
        kind: "initials",
        initials: faceInitials(member, member.name),
        color: faceColor(member),
      };
}
const FACE_COLORS: Record<string, string> = {
  violet: "#8570B0",
  blue: "#4F72C8",
  green: "#3F8F63",
  amber: "#B07A1E",
  rose: "#B04F72",
  teal: "#2E7E78",
  slate: "#64748B",
};
export function faceColor(member: Member | undefined) {
  return FACE_COLORS[member?.avatar.color ?? ""] ?? "#6E6E6E";
}
export function faceInitials(member: Member | undefined, name: string) {
  const fromRecord = member?.avatar.initials.trim();
  return (fromRecord || name.trim().slice(0, 1) || "?").slice(0, 2).toUpperCase();
}

/**
 * Today's Your move (§5.9, §10.2): the server's rows, grouped by lead (the
 * chief first, then project leads by name; newest first inside). An ask that
 * was just answered keeps its place for its receipt, and a held send stays
 * with its Cancel, in the group of the lead it sat with; neither counts. The
 * Nora tile and the nav badge count the server's rows only.
 */
export interface YourMoveGroup {
  key: string;
  lead: Member | undefined;
  name: string;
  rows: YourMoveItem[];
}
/** The lead an ask sits with, as the server places it: its asking lead, the project lead that asked for the work, else the chief. */
function askLead(state: TeamState, ask: Ask) {
  const member = (id: string | undefined) =>
    state.members.find((m) => m.id === id);
  const asker = member(ask.memberId);
  if (asker?.kind === "lead" || asker?.kind === "project-lead") return asker;
  const requester = member(
    state.assignments.find((a) => a.id === ask.assignmentId)?.requester,
  );
  return requester?.kind === "project-lead" ? requester : chiefOf(state);
}
/**
 * Your move's rows: the server's, with the settled asks (a receipt, a held
 * send, an older approval to confirm again) back in their places, grouped
 * order: by lead, newest first.
 */
function yourMoveRows(state: TeamState, now: number): YourMoveItem[] {
  const listed = new Set(
    (state.yourMove ?? []).flatMap((r) => (r.askId ? [r.askId] : [])),
  );
  const settled: YourMoveItem[] = state.asks
    .filter(
      (a) =>
        !listed.has(a.id) &&
        (isHeldSend(a, state.grants) || showsReceipt(a, now) || needsReconfirm(a, state.grants)),
    )
    .map((ask) => ({
      key: `ask:${ask.id}`,
      kind: "ask",
      title: ask.title,
      asker: state.members.find((m) => m.id === ask.memberId)?.name ?? "Team",
      memberId: ask.memberId,
      leadId: askLead(state, ask)?.id ?? null,
      project: null,
      at: ask.createdAt,
      askId: ask.id,
      taskId: ask.taskId,
      decisionId: null,
      threadId: ask.threadId,
      baseBranch: null,
      prUrl: null,
      detail: null,
      open: null,
      options: [],
      recommended: null,
      recommendedBecause: "",
      autoShipId: null,
      projectId: null,
      proposalId: null,
      due: ask.due,
      housekeeping: false,
    }));
  const chief = chiefOf(state);
  const leadName = (row: YourMoveItem) =>
    state.members.find((m) => m.id === row.leadId)?.name ?? "";
  const rank = (row: YourMoveItem) =>
    row.leadId !== null && row.leadId === chief?.id ? 0 : row.leadId ? 1 : 2;
  // The server's order, with the settled asks back in their places.
  return settled.length
    ? [...(state.yourMove ?? []), ...settled].sort(
        (a, b) =>
          rank(a) - rank(b) ||
          leadName(a).localeCompare(leadName(b)) ||
          (a.leadId ?? "").localeCompare(b.leadId ?? "") ||
          Date.parse(b.at) - Date.parse(a.at) ||
          a.key.localeCompare(b.key),
      )
    : (state.yourMove ?? []);
}
/** Rows grouped by lead, in the order given (the chief first, then project leads by name). */
function groupByLead(state: TeamState, rows: readonly YourMoveItem[]): YourMoveGroup[] {
  const groups: YourMoveGroup[] = [];
  for (const row of rows) {
    const key = row.leadId ?? "harbormaster";
    let group = groups.find((g) => g.key === key);
    if (!group) {
      const lead = state.members.find((m) => m.id === row.leadId);
      group = { key, lead, name: lead?.name ?? "Harbormaster", rows: [] };
      groups.push(group);
    }
    group.rows.push(row);
  }
  return groups;
}
export function yourMoveGroups(
  state: TeamState,
  now = teamClock(),
): YourMoveGroup[] {
  return groupByLead(state, yourMoveRows(state, now));
}
/**
 * Today's Your move, most urgent first (§5.9):
 *
 * - `first`: what's due, soonest first (overdue at the top), then reviewed
 *   work ready to ship or merge, newest first. A due row stays here at any age.
 * - `groups`: decisions and everything else, by lead, newest first.
 * - `cleanup`: housekeeping, folded: "Ship or let go of unshipped work"
 *   before boat deletes a stopped sandbox.
 * - `older`: whatever has waited over a week with no due time, folded,
 *   newest first. It never leads the list.
 */
export interface YourMoveSections {
  first: YourMoveItem[];
  groups: YourMoveGroup[];
  cleanup: YourMoveItem[];
  older: YourMoveItem[];
}
export function yourMoveSections(state: TeamState, now = teamClock()): YourMoveSections {
  const asks = new Map(state.asks.map((a) => [a.id, a]));
  const rows = yourMoveRows(state, now);
  const due = (row: YourMoveItem) => row.due ?? asks.get(row.askId ?? "")?.due ?? null;
  const ready = (row: YourMoveItem) => {
    const ask = asks.get(row.askId ?? "");
    return row.kind === "ship" || row.kind === "merge" || (!!ask && askTier(ask) === 1);
  };
  const newest = (a: YourMoveItem, b: YourMoveItem) => Date.parse(b.at) - Date.parse(a.at) || a.key.localeCompare(b.key);
  const first: YourMoveItem[] = [];
  const rest: YourMoveItem[] = [];
  const cleanup: YourMoveItem[] = [];
  const older: YourMoveItem[] = [];
  for (const row of rows) {
    if (due(row)) first.push(row);
    else if (row.housekeeping) cleanup.push(row);
    else if (isOlder(row, now)) older.push(row);
    else if (ready(row)) first.push(row);
    else rest.push(row);
  }
  first.sort(
    (a, b) =>
      Number(!due(a)) - Number(!due(b)) ||
      (due(a) ?? "").localeCompare(due(b) ?? "") ||
      newest(a, b),
  );
  return {
    first,
    groups: groupByLead(state, rest),
    cleanup: cleanup.sort(newest),
    older: older.sort(newest),
  };
}
/** Something Harbormaster retired in the last week: an ask, or a Your move row without one. */
export interface RetiredItem {
  key: string;
  title: string;
  reason: string;
  at: string;
  ask: Ask | null;
  threadId: string | null;
  taskId: string | null;
}
/**
 * Recently retired, newest first: asks Harbormaster retired in the last week
 * (src/team/relevance.ts, src/team/stale-asks.ts), with the reason each card
 * says, and the Your move rows it retired without an ask.
 */
export function recentlyRetired(state: TeamState, now = teamClock()): RetiredItem[] {
  const recent = (at: string) => now - Date.parse(at) < RETIRED_SHOWN_MS;
  return [
    ...state.asks
      .filter((a) => a.state === "retired" && recent(a.updatedAt))
      .map((ask) => ({
        key: `ask:${ask.id}`,
        title: ask.title,
        reason: ask.closedReason ?? "",
        at: ask.updatedAt,
        ask,
        threadId: ask.threadId,
        taskId: ask.taskId,
      })),
    ...(state.retiredRows ?? [])
      .filter((row) => recent(row.at))
      .map((row) => ({
        key: `row:${row.key}:${row.since}`,
        title: row.title,
        reason: row.reason,
        at: row.at,
        ask: null,
        threadId: row.threadId,
        taskId: row.taskId,
      })),
  ].sort((a, b) => b.at.localeCompare(a.at) || a.key.localeCompare(b.key));
}
/** The one needs-you count: Your move's rows, only while Team is on. */
export const yourMoveCount = (state: TeamState | undefined) =>
  state?.enabled ? (state.yourMove ?? []).filter((row) => row.kind !== "shipped").length : 0;
/** "just now", "12 min ago", "3 h ago", "2 days ago". */
export function ageText(at: string, now: number) {
  const minutes = Math.floor((now - Date.parse(at)) / 60_000);
  if (!Number.isFinite(minutes) || minutes < 1) return "just now";
  if (minutes < 60) return `${minutes} min ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours} h ago`;
  const days = Math.floor(hours / 24);
  return days === 1 ? "1 day ago" : `${days} days ago`;
}
/**
 * A row's full wording, for its accessible label: a decision's whole question
 * and context line, else its title.
 */
export const yourMoveFullText = (row: YourMoveItem) =>
  (row.kind === "decision" && row.detail) || row.title;
/** The tooltip: the full wording, with what a Ship, Merge or blocker row is about. */
export const yourMoveTooltip = (row: YourMoveItem) =>
  row.kind === "decision"
    ? yourMoveFullText(row)
    : [row.title, row.detail].filter(Boolean).join(" · ");
/** "<asker> · <project> · <age>": who waits, where, and for how long. */
export function yourMoveMeta(row: YourMoveItem, now: number) {
  return [row.asker, row.project, ageText(row.at, now)]
    .filter(Boolean)
    .join(" · ");
}
/**
 * What a row's button does, by kind. Every one is a path that already exists:
 * asks answer through answerAsk and its confirm step; a decision's options
 * answer it like the overview's card (answerDecision, after Undo's 4 seconds);
 * Ship and Merge open the owner's confirmation in the task's chat; the rest
 * only open a page.
 */
export type YourMoveAction =
  | { kind: "answer"; askId: string }
  | {
      kind: "decide";
      decisionId: string;
      options: string[];
      recommended: string | null;
      threadId: string | null;
    }
  | { kind: "ship"; taskId: string; label: string }
  | { kind: "merge"; taskId: string; label: string }
  /** An automatic ship: Undo (the owner's tap), and the project's Delivery settings (its kill switch). */
  | { kind: "undo"; autoShipId: string; projectId: string | null }
  /** A project's proposed checks, to read (its commands and the id to say); Open goes to the chief's chat. */
  | { kind: "checks"; proposalId: string }
  | { kind: "open-thread"; threadId: string }
  | { kind: "open-task"; taskId: string }
  | { kind: "open-sign-in" };
export function yourMoveAction(row: YourMoveItem): YourMoveAction | null {
  if (row.kind === "ask" && row.askId) return { kind: "answer", askId: row.askId };
  if (row.kind === "decision" && row.decisionId && row.options.length)
    return {
      kind: "decide",
      decisionId: row.decisionId,
      options: row.options,
      recommended: row.recommended,
      threadId: row.threadId,
    };
  if (row.kind === "shipped" && row.autoShipId)
    return { kind: "undo", autoShipId: row.autoShipId, projectId: row.projectId };
  if (row.kind === "checks" && row.proposalId) return { kind: "checks", proposalId: row.proposalId };
  if (row.kind === "ship" && row.taskId)
    return {
      kind: "ship",
      taskId: row.taskId,
      label: `Ship to ${[row.project, row.baseBranch ?? "main"].filter(Boolean).join(" ")}`,
    };
  if (row.kind === "merge" && row.taskId) {
    const pr = row.prUrl?.match(/\/pull\/(\d+)/)?.[1];
    return { kind: "merge", taskId: row.taskId, label: pr ? `Merge PR #${pr}` : "Merge" };
  }
  if (row.open === "sign-in") return { kind: "open-sign-in" };
  if (row.open === "thread" && row.threadId)
    return { kind: "open-thread", threadId: row.threadId };
  if (row.taskId) return { kind: "open-task", taskId: row.taskId };
  return null;
}

/**
 * Where a Your move row's buttons go on desktop. One or two short buttons
 * sit in their own column beside the title (the title gives way and ends in
 * an ellipsis); a decision's options, a Decide or free-text ask, a
 * confirmation in progress, or more than two buttons go under the text, as on
 * the phone. Either way they never cover the title.
 */
export function yourMoveActionsBelow(row: YourMoveItem, ask?: Ask): boolean {
  if (row.kind === "decision") return row.options.length > 0;
  // Under its commands and the words that apply it.
  if (row.kind === "checks") return true;
  if (!ask) return false;
  if (ask.state !== "open") return true;
  if (ask.verb === "Decide" || ask.options.some((o) => o.id === "free-text"))
    return true;
  const notNow = !ask.options.some((o) => o.label === ask.secondary);
  return ask.options.length + (notNow ? 1 : 0) > 2;
}
/**
 * "Recommended: Short headline because it fits on a phone", for a decision
 * row whose orchestrator recommends one of its options.
 */
export function rowRecommendationText(row: YourMoveItem): string | null {
  if (!row.recommended) return null;
  return `Recommended: ${row.recommended}${row.recommendedBecause ? ` because ${row.recommendedBecause}` : ""}`;
}
