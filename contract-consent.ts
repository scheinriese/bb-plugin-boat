import { z } from "zod";

/**
 * The owner's OK to one guarded action (docs/team/SPEC.md §5.11). One record
 * type for every path: the overview's and Today's Ship and Merge, a Team
 * ask's tap and confirm, and an answer to a Harbormaster decision. The ship
 * and merge guards and team_grant_use all read it.
 *
 * The plugin makes one only inside a UI RPC handler (src/owner-consent.ts),
 * the channel bb's app calls when the owner taps or clicks, on the desktop or
 * the phone. Agent tools never get one. It names exactly what the owner chose:
 * an ask at one revision and option, one task's ship or merge request, or
 * one decision's answer.
 */
export const ownerConsentSchema = z.object({
  id: z.string(),
  channel: z.literal("bb-ui"),
  /** The UI RPC method that made it. */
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
  ]),
  at: z.string(),
});
export type OwnerConsent = z.infer<typeof ownerConsentSchema>;
export type ConsentSubject = OwnerConsent["subject"];

/** A grant counts only with the owner's consent from bb's UI, for its own ask. */
export function grantConsented(grant: { askId: string; consent?: OwnerConsent | null }): boolean {
  const consent = grant.consent;
  return consent?.channel === "bb-ui" && consent.subject.kind === "ask" && consent.subject.askId === grant.askId;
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
 * Project settings switch (a UI handler, its OwnerConsent's id in ref) or by
 * the owner's own words in that project's orchestrator chat (a user-started
 * turn, the message's id in ref). It ships nothing before effectiveAt (the
 * 30 s hold), nor while paused; turning it off needs no check.
 */
export const autoPolicySchema = z.object({
  id: z.string(),
  kind: z.literal("policy"),
  projectId: z.string(),
  mode: z.literal("auto"),
  /**
   * Only the owner's own words in the project's orchestrator chat turn it on
   * (boat_delivery_policy). bb can't tell a tap in its app from a CLI client,
   * so no settings switch can (docs/team/SPEC.md §5.12).
   */
  source: z.literal("chat"),
  /** The owner's message (conversation outline id); used once. */
  ref: z.string(),
  /** The orchestrator chat and the owner's words. */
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
