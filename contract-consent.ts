import { z } from "zod";

/** One repository's head as the plugin read it (contract-team.ts repoHeadSchema; repeated here, which that module imports). */
const boundHeadSchema = z.object({ path: z.string(), head: z.string(), base: z.string(), branch: z.string(), commits: z.number().int().nonnegative() });

/** What a chief-chat consent's provenance says, wherever it's shown. */
export const CHIEF_CHAT_PROVENANCE = "owner words in chief chat";

/**
 * The owner's own message in the chief's home chat, as the plugin read it
 * from bb (src/team/chief-consent.ts): the chat, bb's id for the message,
 * the message verbatim and when they wrote it. Never an agent's words.
 */
export const ownerWordsSchema = z.object({
  provenance: z.literal(CHIEF_CHAT_PROVENANCE),
  threadId: z.string(),
  messageId: z.string(),
  quote: z.string(),
  writtenAt: z.string(),
});
export type OwnerWordsRecord = z.infer<typeof ownerWordsSchema>;

/**
 * The owner's OK to one guarded action (docs/team/SPEC.md §5.11, §5.13). One
 * record type for every path: the overview's and Today's Ship and Merge, a
 * Team ask's tap and confirm, an answer to a Harbormaster decision, and the
 * owner's own words in the chief's chat. The ship and merge guards and
 * team_grant_use all read it.
 *
 * Two channels make one, and nothing else (src/owner-consent.ts):
 * - bb-ui: inside a UI RPC handler, the channel bb's app calls when the
 *   owner taps or clicks, on the desktop or the phone;
 * - chief-chat: team_owner_approve, only after the plugin read the owner's
 *   own typed turn in the chief's current home chat and found its whole
 *   message to be a command naming this item (`words` keeps it).
 * Agent-written text never makes one: no relay, quote, tool output or
 * another member's message. It names exactly what the owner chose: an ask
 * at one revision and option, one task's ship or merge request, one
 * decision's answer, or (chief-chat) one task's ship or merge bound to the
 * head its approving review recorded. Throwing work away has no chief-chat
 * subject: the owner does that in the task's own chat.
 */
export const ownerConsentSchema = z.object({
  id: z.string(),
  channel: z.enum(["bb-ui", "chief-chat"]),
  /** The UI RPC method or agent tool that made it. */
  via: z.string(),
  subject: z.discriminatedUnion("kind", [
    z.object({ kind: z.literal("ask"), askId: z.string(), revision: z.number().int(), option: z.string() }),
    z.object({ kind: z.literal("task"), taskId: z.string(), action: z.enum(["ship", "merge"]), requestId: z.string() }),
    /** A Harbormaster decision's answer, as answerDecision delivers it. Never an OK to ship or discard by itself. */
    z.object({ kind: z.literal("decision"), decisionId: z.string(), answer: z.string() }),
    // No "policy" subject: no tap in bb's app turns auto-ship on, because bb
    // can't tell its app from a CLI client (docs/team/SPEC.md §5.12).
    /** Undo of one automatic ship (a revert commit or a revert pull request). */
    z.object({ kind: z.literal("undo"), auditId: z.string() }),
    /**
     * chief-chat: ship one task, bound to the review that approved it, the
     * head that review recorded, and `checks`: the sha256 of the checks the
     * plugin runs before it (src/auto-checks.ts checksHash), as they were when
     * the owner wrote. A ship whose checks hash differently, or that has none
     * (a record from before), refuses.
     */
    z.object({ kind: z.literal("ship"), taskId: z.string(), reviewId: z.string(), heads: z.array(boundHeadSchema).min(1), checks: z.string().optional() }),
    /** chief-chat: merge one task's pull request at the head its approving review recorded. */
    z.object({ kind: z.literal("merge"), taskId: z.string(), reviewId: z.string(), prUrl: z.string(), head: z.string(), base: z.string() }),
    /**
     * chief-chat only: apply one proposal of a project's own checks
     * (src/check-proposals.ts), its id (which names one set of commands for
     * good) and the hash of its project and commands, so an edit (a new
     * proposal, another id) is never covered. Only the owner's words naming
     * the id make one ("Approve checks c_3f9a2b"); no tap does.
     */
    z.object({ kind: z.literal("checks"), projectId: z.string(), proposalId: z.string(), hash: z.string() }),
  ]),
  at: z.string(),
  /** chief-chat: the owner's message (null for a tap). */
  words: ownerWordsSchema.nullable().default(null),
  /**
   * bb-ui: the tray's message in the chief's home that proved the tap (the
   * chat and the one-time request, src/team/gestures.ts). Absent: an RPC
   * call alone, which an ask's tap or Clear all never accepts.
   */
  gesture: z.object({ threadId: z.string(), requestId: z.string() }).optional(),
});
export type OwnerConsent = z.infer<typeof ownerConsentSchema>;
export type ConsentSubject = OwnerConsent["subject"];

/** The owner's own words in the chief's chat, with the message they came from. */
export const fromChiefChat = (consent: OwnerConsent | null | undefined): consent is OwnerConsent & { words: OwnerWordsRecord } =>
  consent?.channel === "chief-chat" && consent.words !== null && consent.words !== undefined;

/**
 * A grant counts only with the owner's consent for its own ask: a tap in
 * bb's UI, or their own words in the chief's chat naming that ask.
 */
export function grantConsented(grant: { askId: string; consent?: OwnerConsent | null }): boolean {
  const consent = grant.consent;
  if (!consent || consent.subject.kind !== "ask" || consent.subject.askId !== grant.askId) return false;
  return consent.channel === "bb-ui" || fromChiefChat(consent);
}

/**
 * An answered ask whose live grant has no consent record: made before taps
 * were tied to bb's UI handler, and not provably from it. The row offers one
 * step, "Confirm again in bb", which opens the usual confirm.
 */
export function needsReconfirm(
  ask: { id: string; state: string; scope: unknown },
  grants: readonly { askId: string; status: string; consent?: OwnerConsent | null }[],
): boolean {
  return (
    ask.scope !== null &&
    ["answered", "verifying"].includes(ask.state) &&
    grants.some((grant) => grant.askId === ask.id && grant.status === "active" && !grantConsented(grant))
  );
}

/** How an answer reached Team, in the owner's words; null for an older tap (no label). */
export function answerSource(answer: { provenance: string; consent?: OwnerConsent | null } | null | undefined): string | null {
  if (!answer) return null;
  const consent = answer.consent;
  if (answer.provenance === "owner words" || fromChiefChat(consent)) return "Said in the chief's chat";
  // A confirm step: the tray's confirm, or Harbormaster's Ship or Merge form.
  if (consent?.channel === "bb-ui" && (/confirm/i.test(consent.via) || consent.subject.kind === "task"))
    return answer.provenance === "typed reply" ? "Typed reply, confirmed in bb" : "Confirmed in bb";
  if (answer.provenance === "owner tap") return "Tapped in bb";
  if (answer.provenance === "typed reply") return "Typed reply";
  return null;
}

/**
 * The owner's standing policy for one project: it ships automatically after
 * an independent review (docs/team/SPEC.md §5.12). Made only by the owner's
 * own words, in that project's orchestrator chat or (Team on) in the chief's
 * home chat naming the project or all projects (§5.13): a user-started turn,
 * the message's id in ref. It ships nothing before effectiveAt (the 30 s
 * hold), nor while paused; turning it off needs no check.
 */
export const autoPolicySchema = z.object({
  id: z.string(),
  kind: z.literal("policy"),
  projectId: z.string(),
  mode: z.literal("auto"),
  /**
   * Only the owner's own words turn it on: chat, in the project's
   * orchestrator chat (boat_delivery_policy); chief-chat, in the chief's home
   * chat (team_owner_approve). bb can't tell a tap in its app from a CLI
   * client, so no settings switch can (docs/team/SPEC.md §5.12).
   */
  source: z.enum(["chat", "chief-chat"]),
  /** The owner's message (conversation outline id); used once per project. */
  ref: z.string(),
  /** The chat they said it in, and their words. */
  threadId: z.string(),
  quote: z.string(),
  /**
   * The repos and base branches it was approved for (repo lowercased,
   * sorted). A project whose set differs no longer ships automatically: its
   * policy is revoked when saved, and ignored when read.
   */
  scope: z.array(z.object({ repo: z.string(), baseBranch: z.string() })).min(1),
  at: z.string(),
  effectiveAt: z.string(),
  pausedAt: z.string().nullable(),
  /**
   * How its tasks land: push (commits the plugin ships to the base branch)
   * or pr (pull requests the plugin merges); also the delivery it goes back
   * to when turned off.
   */
  landing: z.enum(["pr", "push"]),
  /**
   * The project's own checks it was approved with, in order, each with the
   * repo it runs in (the owner's `--check`; src/auto-checks.ts runs exactly
   * these); absent: the approved commit's package.json scripts. A project
   * whose checks differ, or run in another repo, no longer ships
   * automatically, as for its scope.
   */
  checks: z.array(z.object({ name: z.string(), command: z.string(), repo: z.string().optional() })).optional(),
});
export type AutoPolicy = z.infer<typeof autoPolicySchema>;

/** A project's repos and base branches as a policy's scope: repo lowercased, sorted. */
export function policyScope(repos: readonly { repo: string; baseBranch: string }[]): AutoPolicy["scope"] {
  return repos
    .map((entry) => ({ repo: entry.repo.toLowerCase(), baseBranch: entry.baseBranch }))
    .sort((a, b) => (a.repo === b.repo ? a.baseBranch.localeCompare(b.baseBranch) : a.repo.localeCompare(b.repo)));
}

/** Does the policy still cover exactly these repos and base branches? */
export function inScope(policy: Pick<AutoPolicy, "scope">, repos: readonly { repo: string; baseBranch: string }[]): boolean {
  return JSON.stringify(policyScope(policy.scope)) === JSON.stringify(policyScope(repos));
}

/** A project's own check as consent sees it: its name, its command, and the repo it runs in (absent: every repo). */
export interface CheckEntry {
  name: string;
  command: string;
  repo?: string;
}

/**
 * A check as every hash and comparison of checks takes it: name and command,
 * and its repo (lowercased) when it names one. A check without a repo (set
 * before checks named theirs) runs in every repo of a ship, and keeps the
 * hash it had then.
 */
export function checkEntry({ name, command, repo }: CheckEntry): string[] {
  return repo === undefined ? [name, command] : [name, command, repo.toLowerCase()];
}

/** The same checks, in the same order, each in the same repo (none: the approved commit's package.json scripts)? */
export function sameChecks(a: readonly CheckEntry[] | null | undefined, b: readonly CheckEntry[] | null | undefined): boolean {
  const plain = (checks: readonly CheckEntry[] | null | undefined) => JSON.stringify((checks ?? []).map(checkEntry));
  return plain(a) === plain(b);
}

/** Does the policy still cover this project as it is: exactly its repos and base branches, and exactly its own checks? */
export function covers(policy: Pick<AutoPolicy, "scope" | "checks">, project: { repos: readonly { repo: string; baseBranch: string }[]; checks?: readonly CheckEntry[] | null }): boolean {
  return inScope(policy, project.repos) && sameChecks(policy.checks, project.checks);
}
