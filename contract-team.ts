import { z } from "zod";
import { ownerConsentSchema } from "./contract-consent.ts";
import { checkProposalSchema } from "./contract-auto.ts";
import type { defineRpcContract as DefineRpcContract } from "@get-bb/plugin-sdk";
const defineRpcContract = ((contract: unknown) =>
  contract) as typeof DefineRpcContract;

const text = (max: number) => z.string().trim().min(1).max(max);
export const scopeSchema = z.object({
  actionClass: text(60),
  targets: z.array(text(300)).min(1).max(20),
  members: z.array(text(100)).min(1).max(1),
  expiresAt: z.string().datetime(),
  uses: z.number().int().min(1).max(10).default(1),
});
/**
 * The label bounds 0.3.0 reads: an option's `label` and an ask's
 * `confirmLabel` never exceed them, so a downgraded install still reads every
 * ask. A longer label is kept whole beside them (`fullLabel`,
 * `fullConfirmLabel`), and every surface shows the whole one.
 */
export const LABEL_MAX = 100;
export const CONFIRM_LABEL_MAX = 120;
/** The most a whole label keeps: far past any button, so in practice never cut. */
export const FULL_LABEL_MAX = 1000;
export const optionSchema = z.object({
  id: text(60),
  label: text(LABEL_MAX),
  /** The whole label when it's longer than `label`, the copy 0.3.0 reads. */
  fullLabel: z.string().trim().max(FULL_LABEL_MAX).nullable().default(null),
  effect: text(4000),
  tier: z.enum(["contained", "confirm"]),
  recommended: z.boolean().default(false),
  action: z
    .enum(["answer", "deny", "defer", "continue", "cancel", "extend-budget"])
    .default("answer"),
});
export const askInputSchema = z.object({
  memberId: text(100),
  assignmentId: text(100).nullable().default(null),
  threadId: text(200).nullable().default(null),
  verb: z.enum(["Do", "Decide", "Approve", "Review"]),
  title: text(80),
  unblocks: text(120),
  context: z.string().max(12000).default(""),
  due: z.string().datetime().nullable().default(null),
  options: z.array(optionSchema).min(1).max(8),
  secondary: text(60),
  scope: scopeSchema.nullable().default(null),
  confirmLabel: text(CONFIRM_LABEL_MAX).default("Apply this action"),
  /** The whole confirm label when it's longer than `confirmLabel`, the copy 0.3.0 reads. */
  fullConfirmLabel: z.string().trim().max(FULL_LABEL_MAX).nullable().default(null),
  legacyDecisionId: z.string().nullable().default(null),
  taskId: z.string().nullable().default(null),
  /**
   * Why the asker recommends its recommended option: the words after
   * "because" on the card ("Recommended: Merge because its review approved
   * it"). Empty: the card names the option only.
   */
  recommendedBecause: z.string().trim().max(160).default(""),
});
/**
 * The words after "because": no leading "because", no closing full stop, and
 * a sentence's capital dropped from a common first word ("The review passed"
 * reads "the review passed"); names keep theirs.
 */
export const becauseText = (text: string) =>
  text
    .trim()
    .replace(/^because\s+/i, "")
    .replace(/\.$/, "")
    .trim()
    .replace(
      /^(The|It|Its|It's|This|That|These|Those|There|They|We|You|A|An|No|Nothing|All|Both|Everything|Tests|Checks)\b/,
      (word) => word.toLowerCase(),
    );
/**
 * Bound stored text at a word boundary and mark the cut with an ellipsis: the
 * copy of a long label 0.3.0 reads, and long bodies (context, effects).
 */
export function boundText(text: string, max: number) {
  if (text.length <= max) return text;
  const room = text.slice(0, max - 1);
  const space = room.search(/\s\S*$/);
  return (space > max / 2 ? room.slice(0, space) : room).trimEnd() + "…";
}
/** An option's label as the owner reads it: always the whole one. */
export const optionLabel = (option: { label: string; fullLabel?: string | null }) =>
  option.fullLabel || option.label;
/** An ask's confirm label as the owner reads it: always the whole one. */
export const askConfirmLabel = (ask: { confirmLabel: string; fullConfirmLabel?: string | null }) =>
  ask.fullConfirmLabel || ask.confirmLabel;
/** A whole label as stored: the copy 0.3.0 reads, and the whole one when that copy is cut. */
export function labelFields(whole: string, max = LABEL_MAX): { label: string; full: string | null } {
  const text = boundText(whole.trim(), FULL_LABEL_MAX);
  return text.length <= max ? { label: text, full: null } : { label: boundText(text, max), full: text };
}
/**
 * Raw ask input with every long label split as it's stored: an option's
 * `label` over 100 characters (or a `confirmLabel` over 120) keeps the whole
 * text in `fullLabel` (`fullConfirmLabel`) and a word-bounded copy for 0.3.0.
 * Anything that isn't an ask's shape passes through for the schema to refuse.
 */
export function splitLongLabels(input: unknown): unknown {
  if (!input || typeof input !== "object") return input;
  const ask = { ...(input as Record<string, unknown>) };
  if (Array.isArray(ask.options))
    ask.options = ask.options.map((option: unknown) => {
      if (!option || typeof option !== "object") return option;
      const o = option as Record<string, unknown>;
      if (typeof o.label !== "string" || o.label.trim().length <= LABEL_MAX) return o;
      const { label, full } = labelFields(o.label);
      return { ...o, label, fullLabel: o.fullLabel ?? full };
    });
  if (typeof ask.confirmLabel === "string" && ask.confirmLabel.trim().length > CONFIRM_LABEL_MAX) {
    const { label, full } = labelFields(ask.confirmLabel, CONFIRM_LABEL_MAX);
    ask.fullConfirmLabel = ask.fullConfirmLabel ?? full;
    ask.confirmLabel = label;
  }
  return ask;
}
/**
 * What an agent sends to team_create_ask (the engine stores askInputSchema):
 * every option says whether it's the one the asker recommends, exactly one is
 * (the tool refuses anything else), and recommendedBecause says why, so the
 * owner's card always shows one recommended action.
 */
export const askToolInputSchema = askInputSchema.omit({ fullConfirmLabel: true }).extend({
  options: z
    .array(
      optionSchema.omit({ fullLabel: true }).extend({
        label: text(FULL_LABEL_MAX).describe("The outcome in a few words; the owner's button shows it whole"),
        recommended: z
          .boolean()
          .describe("true on exactly one option: the one you would pick. Its button is the primary one on the owner's card."),
      }),
    )
    .min(1)
    .max(8),
  confirmLabel: text(FULL_LABEL_MAX).default("Apply this action"),
  recommendedBecause: text(160).describe(
    "Why you recommend that option, as the words after \"because\" on the card, e.g. \"its review approved it and nothing changed since\".",
  ),
});
export const memberSchema = z.object({
  id: z.string(),
  name: text(40),
  role: text(80),
  kind: z.enum(["lead", "specialist", "project-lead"]),
  homeThreadId: z.string().nullable(),
  previousHomeThreadIds: z.array(z.string()),
  projectId: z.string(),
  orchestratorProjectId: z.string().nullable(),
  standingInstructions: z.string(),
  placement: z.enum(["sandbox", "mac", "either"]),
  status: z.enum(["active", "paused", "archived"]),
  // User intent survives native archival and lookup outages independently.
  pauseRequested: z.boolean().default(false),
  availability: z
    .enum(["available", "unknown", "unavailable"])
    .default("available"),
  avatar: z.object({ initials: z.string(), color: z.string() }),
  revision: z.number(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type Member = z.infer<typeof memberSchema>;
export const resultSchema = z.object({
  status: z.enum(["done", "partial", "blocked"]),
  summary: text(3000),
  delivered: text(3000),
  evidence: text(3000),
  files: z.array(z.string()).max(30).default([]),
  openQuestions: z.string().max(3000).default("none"),
});
export const assignmentInputSchema = z.object({
  assignee: text(100),
  mode: z.enum(["work", "consult", "notify"]),
  title: text(120),
  brief: text(12000),
  doneWhen: z.string().max(500).default(""),
  parentId: z.string().nullable().default(null),
  dedupeKey: z.string().max(300).nullable().default(null),
  wallHours: z.number().min(1).max(72).default(12),
});
export type AssignmentInput = z.infer<typeof assignmentInputSchema>;
export const assignmentSchema = assignmentInputSchema.extend({
  id: z.string(),
  rootId: z.string(),
  depth: z.number(),
  requester: z.string(),
  origin: z.object({
    kind: z.enum(["user", "member"]),
    id: z.string(),
    source: z.string(),
  }),
  watchers: z.array(z.string()),
  status: z.enum([
    "queued",
    "delivered",
    "running",
    "waiting",
    "needs-user",
    "paused",
    "closed",
  ]),
  outcome: z
    .enum(["done", "partial", "blocked", "cancelled", "expired"])
    .nullable(),
  result: resultSchema.nullable(),
  lastProgress: z.string().nullable(),
  taskIds: z.array(z.string()).default([]),
  decisionIds: z.array(z.string()).default([]),
  threadId: z.string().nullable(),
  continues: z.number(),
  turns: z.number(),
  maxTurns: z.number(),
  treeTurnLimit: z.number().default(120),
  waitUntil: z.string().nullable().default(null),
  deadline: z.string(),
  revision: z.number(),
  createdAt: z.string(),
  updatedAt: z.string(),
  hiddenFromTeam: z.boolean().optional(),
});
export type Assignment = z.infer<typeof assignmentSchema>;
/** One repository of a task as the plugin read it from its sandbox. */
export const repoHeadSchema = z.object({
  path: z.string(),
  head: z.string(),
  base: z.string(),
  branch: z.string(),
  commits: z.number().int().nonnegative(),
});
export type RepoHead = z.infer<typeof repoHeadSchema>;
/**
 * What a ship ask covers, as the plugin read it (never the agent's words):
 * the task's title and base from Harbormaster, and each repo's head. For one
 * task and one use, read from the sandbox when the confirm opened, and the
 * grant's use must match it. For a standing grant, the head the task's
 * latest approving independent review recorded (empty: none yet).
 */
export const shipWorkSchema = z.object({
  taskId: z.string(),
  title: z.string(),
  baseBranch: z.string(),
  repos: z.array(repoHeadSchema),
  source: z.enum(["sandbox", "review"]),
  readAt: z.string(),
});
export type ShipWork = z.infer<typeof shipWorkSchema>;
export const answerSchema = z.object({
  option: z.string(),
  text: z.string(),
  at: z.string(),
  surface: z.string(),
  /**
   * From the handler that recorded it, never from the input: "owner tap" came
   * through a UI RPC handler, "typed reply" through team_answer_card, "owner
   * words" from the owner's own message in the chief's chat
   * (team_owner_approve, docs/team/SPEC.md §5.13). "unverified tap" is only on
   * answers stored before taps were tied to that handler and not provably
   * from it; nothing writes it now.
   */
  provenance: z.enum(["owner tap", "typed reply", "owner words", "unverified tap"]),
  /** The owner's consent that made this answer take effect (its tap, or its confirm). */
  consent: ownerConsentSchema.nullable().default(null),
});
export const askSchema = askInputSchema.extend({
  id: z.string(),
  tier: z.enum(["contained", "confirm"]),
  state: z.enum([
    "open",
    "confirming",
    "verifying",
    "answered",
    "expired",
    "withdrawn",
    "superseded",
    /**
     * Harbormaster closed it itself because what it asked about no longer
     * needs the owner (its pull request merged or closed, its task shipped
     * or closed, its sandbox deleted, a newer ask replaced it, its scope
     * expired: src/team/relevance.ts, src/team/stale-asks.ts). Only the
     * question goes: nothing was answered, approved or let go, and it can
     * never be approved afterwards.
     */
    "retired",
  ]),
  answer: answerSchema.nullable(),
  /**
   * Why Harbormaster closed it itself, in plain words its card shows (a
   * retired ask: src/team/relevance.ts, src/team/stale-asks.ts). Null: the
   * closed state's usual line.
   */
  closedReason: z.string().max(400).nullable().default(null),
  /**
   * The chief's recommendation (team_recommend), for an ask whose asker
   * recommended nothing: the card shows it instead. Null: none recorded.
   */
  chiefRecommends: z
    .object({
      option: z.string(),
      because: z.string().max(160),
      memberId: z.string(),
      at: z.string(),
    })
    .nullable()
    .default(null),
  /** A ship ask's plugin-read facts, shown on its confirm (shipWorkSchema). */
  work: z.array(shipWorkSchema).nullable().default(null),
  after: z.object({
    ranAt: z.string().nullable(),
    /** Who saw it run: Harbormaster itself (Clear all closed its task); absent, the asking member reported it. */
    ranBy: z.literal("harbormaster").optional(),
    revocable: z.boolean(),
    heldUntil: z.string().nullable(),
    undoUntil: z.string().nullable(),
    /** The guarded action failed after its grant's use was spent (a push that stopped), and why. */
    failure: z.object({ at: z.string(), reason: z.string() }).nullable().default(null),
  }),
  deferredUntil: z.string().nullable(),
  revision: z.number(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type Ask = z.infer<typeof askSchema>;
/**
 * A ship ask: the owner's approval for the ship guard (a `ship` scope). It
 * may name its task in `taskId` too, and still ships through its own confirm.
 */
export const isShipScopeAsk = (ask: Pick<Ask, "scope">) =>
  ask.scope?.actionClass === "ship";
/**
 * A Review ask for a task's pull request: the owner confirms it in
 * Harbormaster's Merge form, never in the ask's own confirm. Route by the
 * ask's kind, never by `taskId` alone: a ship ask names its task too. An ask
 * only names a task with no pull request when it ships it (team_create_ask
 * refuses the rest).
 */
export const isMergeAsk = <A extends Pick<Ask, "taskId" | "scope">>(
  ask: A,
): ask is A & { taskId: string } => !!ask.taskId && !isShipScopeAsk(ask);
/**
 * Does the owner's answer with this option take effect at once? Not one
 * that waits for its confirm, Not now, or a Review ask's Merge (its Merge
 * form confirms it). One that does is the owner's tap only with the tray's
 * message to prove it (src/team/gestures.ts).
 */
export function answerTakesEffect(ask: Pick<Ask, "taskId" | "scope" | "options">, optionId: string): boolean {
  if (optionId === "defer" || isMergeAsk(ask)) return false;
  const option = ask.options.find((o) => o.id === optionId);
  return option !== undefined && option.action !== "defer" && option.tier !== "confirm";
}
export const grantSchema = scopeSchema.extend({
  id: z.string(),
  askId: z.string(),
  status: z.enum(["active", "used", "revoked", "expired"]),
  usesLeft: z.number(),
  notBefore: z.string(),
  /** The owner's confirm that made it; a grant without one counts for nothing. */
  consent: ownerConsentSchema.nullable().default(null),
  /** The ship facts the owner confirmed (the ask's `work` then). */
  work: z.array(shipWorkSchema).nullable().default(null),
  revision: z.number(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type Grant = z.infer<typeof grantSchema>;
/**
 * The owner's OK said in the chief's chat (docs/team/SPEC.md §5.13): its
 * consent record (channel chief-chat, with the message it came from), whether
 * a batch ("everything that's reviewed") resolved to it, and its one use.
 * Its subject binds it: a ship to the head its approving review recorded, a
 * merge to its reviewed pull request head, an ask to its id. Written only by
 * team_owner_approve; the ship guard and the merge spend it once, right
 * before they act, and one message approves each item once.
 */
export const ownerApprovalSchema = z.object({
  id: z.string(),
  consent: ownerConsentSchema,
  batch: z.boolean(),
  status: z.enum(["active", "used", "void"]),
  expiresAt: z.string(),
  usedAt: z.string().nullable(),
  /** What became of it, in a few words ("Shipped 2 commits to main (abc1234)"). */
  outcome: z.string().nullable(),
  revision: z.number(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type OwnerApproval = z.infer<typeof ownerApprovalSchema>;
export const incidentSchema = z.object({
  id: z.string(),
  title: z.string(),
  assignmentId: z.string().nullable(),
  resolvedAt: z.string().nullable(),
  createdAt: z.string(),
});
export const receiptSchema = z.object({
  id: z.string(),
  assignmentId: z.string().nullable(),
  threadId: z.string(),
  nonce: z.string(),
  kind: z.enum(["assignment", "result", "continue", "answer"]),
  text: z.string(),
  state: z.enum(["pending", "sending", "uncertain", "accepted", "failed"]),
  delivery: z.string().nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type Receipt = z.infer<typeof receiptSchema>;
/**
 * One row of Today's "Your move": something waiting on the owner, after
 * dedupe. Collected on the server from the existing ledgers (src/team/your-move.ts);
 * the Nora tile and the nav badge count these rows.
 */
export const yourMoveItemSchema = z.object({
  /** Stable per thing waiting: `ask:<id>`, `ship:<task>`, `merge:<task>`, `decision:<id>`, `blocker:…`, `shipped:<audit id>`, `checks:<proposal id>`. */
  key: z.string().max(300),
  /**
   * shipped: an automatic ship or merge (auto delivery), or one the owner OK'd in the chief's chat, with Undo; it doesn't wait on the owner, so it isn't counted.
   * checks: a project's proposed checks, waiting for the owner's approval (proposalId; the commands are in TeamState.checkProposals).
   */
  kind: z.enum(["ask", "ship", "merge", "decision", "blocker", "shipped", "checks"]),
  /** The full title; surfaces truncate it to one line and keep it in the tooltip. */
  title: z.string().max(400),
  /** Who is waiting on you: a member's name, or Harbormaster for its own setup. */
  asker: z.string().max(100),
  memberId: z.string().nullable(),
  /** The group it belongs to: the chief or a project lead (member id). */
  leadId: z.string().nullable(),
  project: z.string().max(200).nullable(),
  /** When it started waiting: the age, and newest first within a group. */
  at: z.string(),
  askId: z.string().nullable().default(null),
  taskId: z.string().nullable().default(null),
  decisionId: z.string().nullable().default(null),
  /** Where Open goes for a thread. */
  threadId: z.string().nullable().default(null),
  baseBranch: z.string().nullable().default(null),
  prUrl: z.string().nullable().default(null),
  /** Why it waits, for the tooltip. Never an id. */
  detail: z.string().max(600).nullable().default(null),
  /** Rows without a button of their own open their thread, task or the sign-in page. */
  open: z.enum(["thread", "task", "sign-in"]).nullable().default(null),
  /**
   * A decision's own options, recommended first: each is a Decide button that
   * answers it the way the overview does (answerDecision). Empty: it opens.
   */
  options: z.array(z.string().max(200)).max(8).default([]),
  /** The option the orchestrator recommends (a tap accepts its recommendation). */
  recommended: z.string().max(200).nullable().default(null),
  /** Why, from its recommendation: the words after "because" on the row. */
  recommendedBecause: z.string().max(160).default(""),
  /** shipped: its audit entry (Undo), and the project whose Delivery settings hold the kill switch. */
  autoShipId: z.string().nullable().default(null),
  projectId: z.string().nullable().default(null),
  /** checks: the proposal it approves. */
  proposalId: z.string().nullable().default(null),
  /** An ask's due time: due rows lead Your move and the tray, soonest first, at any age. */
  due: z.string().nullable().default(null),
  /**
   * Housekeeping rather than a decision: "Ship or let go of unshipped work"
   * before boat deletes a stopped sandbox. It waits in the folded Cleanup group.
   */
  housekeeping: z.boolean().default(false),
});
export type YourMoveItem = z.infer<typeof yourMoveItemSchema>;
/**
 * A Your move row Harbormaster retired without an ask to close: a pull
 * request task ready before Team (no Review ask) whose pull request merged or
 * closed on GitHub (src/team/relevance.ts). The task stays as it is; Today
 * lists the row under Recently retired for a week, and it comes back only
 * once the task is ready again (`since` is its readyAt then).
 */
export const retiredRowSchema = z.object({
  key: z.string().max(300),
  taskId: z.string().max(100),
  title: z.string().max(400),
  reason: z.string().max(400),
  /** When Harbormaster retired it. */
  at: z.string(),
  /** The row's own time when it was retired: the task's readyAt. */
  since: z.string(),
  threadId: z.string().nullable(),
  prUrl: z.string().nullable(),
});
export type RetiredRow = z.infer<typeof retiredRowSchema>;
/**
 * Clear all in the tray's Cleanup group (src/team/cleanup.ts): the cards it
 * kept, each with why in plain words (an archive that failed, a dirty tree,
 * a card that changed meanwhile), and the cards a Clear all is working on now.
 */
export const cleanupStateSchema = z.object({
  kept: z.array(z.object({ askId: z.string().max(100), reason: z.string().max(400), at: z.string() })).max(500).default([]),
  busy: z.array(z.string().max(100)).max(500).default([]),
});
export type CleanupState = z.infer<typeof cleanupStateSchema>;
export const beforeTeamTaskSchema = z.object({
  taskId: z.string(),
  title: z.string().max(200),
  threadId: z.string().nullable(),
  readyAt: z.string(),
});
export const teamStateSchema = z.object({
  enabledAt: z.string().nullable().default(null),
  beforeTeam: z.array(beforeTeamTaskSchema).max(1000).default([]),
  enabled: z.boolean(),
  now: z.string(),
  rules: z.string(),
  members: z.array(memberSchema),
  assignments: z.array(assignmentSchema),
  asks: z.array(askSchema),
  incidents: z.array(incidentSchema),
  receipts: z.array(receiptSchema),
  grants: z.array(grantSchema),
  legacyDecisionIds: z.array(z.string()),
  workbench: z.boolean(),
  /** Everything waiting on the owner, grouped by lead and newest first (§5.9). */
  yourMove: z.array(yourMoveItemSchema).max(2000).default([]),
  /**
   * Asks whose work is already done, from Harbormaster's own task records
   * (closed, merged, or shipped since: src/team/finished-asks.ts). The tray
   * and the strip leave them out, as Your move does.
   */
  finishedAsks: z.array(z.string()).max(2000).default([]),
  /**
   * Ship asks whose work changed after they were raised (a turn ran or runs
   * on a task they name): the card shows no recommendation for them
   * (src/team/review-recommendation.ts).
   */
  staleRecommendations: z.array(z.string()).max(2000).default([]),
  /**
   * Projects' proposed checks waiting for the owner, with their exact
   * commands: the tray and Your move show each, with its tap
   * (src/check-proposals.ts). Oldest first.
   */
  checkProposals: z.array(checkProposalSchema).max(100).default([]),
  /** Your move rows retired in the last week without an ask (retiredRowSchema), for Recently retired. */
  retiredRows: z.array(retiredRowSchema).max(500).default([]),
  /** Clear all in the tray's Cleanup group: what it kept and why, and what it's working on. */
  cleanup: cleanupStateSchema.default({ kept: [], busy: [] }),
});
export type TeamState = z.infer<typeof teamStateSchema>;
export const TEAM_SIDEBAR_LIMITS = {
  members: 200,
  projects: 200,
  hidden: 201,
  backgroundThreads: 100,
} as const;
const sidebarId = z.string().min(1).max(200);
export const teamMemberDtoSchema = z.object({
  memberId: sidebarId,
  threadId: sidebarId,
  bbProjectId: sidebarId,
  orchestratorProjectId: sidebarId.nullable(),
  name: z.string().max(40),
  kind: memberSchema.shape.kind,
  avatar: z.object({ initials: z.string().max(8), color: z.string().max(32) }),
  status: memberSchema.shape.status,
  preview: z.object({
    kind: z.enum(["needs-you", "activity", "counts", "last-message"]),
    text: z.string().max(160),
    tone: z.enum(["neutral", "attention", "danger", "success"]),
  }),
  unread: z.object({
    messages: z.number().int().nonnegative(),
    cards: z.number().int().nonnegative(),
  }),
  order: z.number().int(),
  backgroundThreadIds: z
    .array(sidebarId)
    .max(TEAM_SIDEBAR_LIMITS.backgroundThreads),
});
export const teamSidebarSchema = z.object({
  version: z.literal(1),
  enabled: z.literal(true),
  yourMove: z.object({
    count: z.number().int().nonnegative(),
    overdue: z.number().int().nonnegative(),
    confirm: z.number().int().nonnegative(),
  }),
  projects: z
    .array(
      z.object({
        bbProjectId: sidebarId,
        orchestratorProjectId: sidebarId.nullable(),
        icon: z.string().max(64),
        leadThreadId: sidebarId,
      }),
    )
    .max(TEAM_SIDEBAR_LIMITS.projects),
  lead: teamMemberDtoSchema.nullable(),
  members: z.array(teamMemberDtoSchema).max(TEAM_SIDEBAR_LIMITS.members),
  hideFromSections: z.array(sidebarId).max(TEAM_SIDEBAR_LIMITS.hidden),
  revision: z.string().max(64),
  truncated: z.boolean(),
});
export type TeamSidebar = z.infer<typeof teamSidebarSchema>;
const answerInput = z.object({
  askId: text(100),
  revision: z.number().int(),
  option: text(60),
  text: z.string().max(4000).default(""),
  // Where the owner tapped, for the receipt only. Provenance never comes from it.
  surface: z
    .enum(["today", "tray", "strip", "board", "confirm-view"])
    .default("today"),
});
/** A one-time request a tap opens, proven by the owner's composer message (src/team/gestures.ts). */
const gestureId = z.string().regex(/^g_[0-9a-f]{32}$/);
const askRef = { askId: text(100), revision: z.number().int() };
/**
 * What a tap that carries consent is for: an answer that takes effect at
 * once, a confirm, or Clear all's cards. (An answer that waits for its
 * confirm, Not now, and Confirm again decide nothing by themselves.)
 */
export const gestureActionSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("answerAsk"), ...askRef, option: text(60) }),
  z.object({ kind: z.literal("confirmAsk"), ...askRef }),
  z.object({ kind: z.literal("clearAll"), items: z.array(z.object(askRef)).min(1).max(200) }),
]);
export const teamRpcContract = defineRpcContract({
  teamState: {
    input: z.null(),
    output: teamStateSchema,
    // Your move also reads the overview and the setup reading (TAGS in contract.ts).
    tags: () => ["boat:team", "boat:tasks", "boat:setup"],
  },
  teamSave: {
    input: z.object({
      enabled: z.boolean(),
      name: text(40).optional(),
      homeThreadId: text(200).optional(),
      standingInstructions: z.string().max(20000).optional(),
      rules: z.string().max(4000).optional(),
    }),
    output: z.object({ ok: z.literal(true) }),
  },
  askNora: {
    input: z.object({ text: text(4000) }),
    output: z.object({ threadId: z.string(), queued: z.boolean() }),
  },
  /**
   * Step 1 of a tap that carries consent: a one-time request for exactly
   * this action. The tray sends `text` in `threadId` (the chief's home)
   * through its composer with `{ boatGesture: requestId }`, then calls the
   * action with `gesture: requestId`. Nothing is decided here.
   */
  openOwnerGesture: {
    input: gestureActionSchema,
    output: z.object({ requestId: z.string(), text: z.string(), threadId: z.string(), expiresAt: z.string() }),
  },
  /** Whether bb's dispatch hook has seen the owner's message for this request yet. */
  ownerGestureState: {
    input: z.object({ requestId: gestureId }),
    output: z.object({ state: z.enum(["open", "proven", "gone"]) }),
  },
  answerAsk: {
    input: answerInput.extend({ gesture: gestureId.optional() }),
    output: z.object({ ask: askSchema, message: z.string() }),
  },
  openAskConfirm: {
    input: z.object({ askId: text(100), revision: z.number().int() }),
    output: z.object({
      ask: askSchema,
      confirmToken: z.string(),
      expiresAt: z.string(),
    }),
  },
  confirmAsk: {
    input: z.object({
      askId: text(100),
      revision: z.number().int(),
      confirmToken: text(200),
      gesture: gestureId.optional(),
    }),
    output: askSchema,
  },
  cancelAskConfirm: {
    input: z.object({ askId: text(100), revision: z.number().int() }),
    output: askSchema,
  },
  cancelHeldSend: {
    input: z.object({ askId: text(100), revision: z.number().int() }),
    output: askSchema,
  },
  /** An older approval with no consent record: confirm it again in bb. */
  reconfirmAsk: {
    input: z.object({ askId: text(100), revision: z.number().int() }),
    output: askSchema,
  },
  resumeTeamMember: {
    input: z.object({ memberId: text(100) }),
    output: z.object({ ok: z.literal(true) }),
  },
  revokeAsk: {
    input: z.object({ askId: text(100) }),
    output: z.object({ ok: z.literal(true) }),
  },
  /**
   * Clear all in the tray's Cleanup group, after its one confirm: let go of
   * exactly these cards, each at the revision the confirm counted, archiving
   * each task's work first (src/team/cleanup.ts). The owner's tap only,
   * proven by their composer message (`gesture`, from openOwnerGesture):
   * never an RPC call alone, an agent tool or a CLI command. Cards that
   * aren't in Cleanup now are left as they are (`skipped`). Nothing is let
   * go before `undoUntil`.
   */
  confirmClearAll: {
    input: z.object({ items: z.array(z.object({ askId: text(100), revision: z.number().int() })).min(1).max(200), gesture: gestureId.optional() }),
    output: z.object({ jobId: z.string(), count: z.number().int(), skipped: z.number().int(), undoUntil: z.string() }),
  },
  /** Undo a Clear all: every card it hasn't let go yet stays (archives already made stay too). */
  undoClearAll: {
    input: z.object({ jobId: text(100) }),
    output: z.object({ stopped: z.number().int() }),
  },
});
export type GestureAction = z.infer<typeof gestureActionSchema>;
export type AnswerInput = Omit<z.infer<typeof answerInput>, "surface"> & {
  surface: z.infer<typeof answerInput>["surface"] | "tool";
};
