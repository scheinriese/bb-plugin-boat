// Whether the task's independent review still recommends merging or
// shipping it: only while the head that approving review recorded is still
// the task's head. Read from Harbormaster's own records, every time Team
// syncs, never once when an ask is raised: a later approval adds the
// recommendation, and a newer review or new commits take it away.
//
// The head: an approving review records the head it saw (BoatService
// settleReview's "review-head": the pull request's head, or each repo's head
// in the sandbox), and only when it read the same head when it started and
// when it finished. A task's head moves only with a turn (its agent commits
// in turns; a turn that moved an approved head adds "Changed since the last
// review" when it ends, and one that left it as it was records it again), so
// the recorded head is the task's head exactly while the latest review is
// that approval and no turn ran, or runs, after it was recorded.
import type { Ask } from "../../contract-team.ts";
import { reviewState } from "../board.ts";
import type { Task } from "../store.ts";

/** What Harbormaster recorded about a task's review and turns. */
export interface ReviewFacts {
  /** Its latest "review" event: "Review <id>: <verdict>", "Review <id> started …" or "Changed since the last review". */
  review: { text: string; at: string } | null;
  /** Its latest "review-head" event: what an approving review recorded. */
  recorded: { text: string; at: string } | null;
  status: Task["status"];
  /** When its latest turn finished. */
  finishedAt: string | null;
}

/** The head an approving review recorded, while it's still the task's head. */
export interface CurrentApproval {
  reviewId: string;
  /** The pull request's head, or each repo's head ("path@sha", comma-joined). */
  head: string;
  /** A short form for the card ("3f9c2e1"). */
  short: string;
}

interface Recorded {
  reviewId?: string;
  heads?: { path?: string; head?: string }[] | null;
  pr?: { head?: string } | null;
}

/** The task's latest approving review and its head, only while nothing changed it since. */
export function currentApproval(facts: ReviewFacts): CurrentApproval | null {
  if (!facts.review || reviewState(facts.review.text) !== "approve") return null;
  const reviewId = /^Review (\S+): /.exec(facts.review.text)?.[1];
  if (!reviewId || !facts.recorded) return null;
  let recorded: Recorded;
  try {
    recorded = JSON.parse(facts.recorded.text) as Recorded;
  } catch {
    return null;
  }
  if (recorded.reviewId !== reviewId) return null;
  const heads = recorded.pr?.head
    ? [recorded.pr.head]
    : (recorded.heads ?? []).flatMap((h) => (h.head ? [`${h.path ?? ""}@${h.head}`] : []));
  // No head (it changed while the review ran, or couldn't be read): nothing approved to point to.
  if (heads.length === 0) return null;
  // A turn running now may be moving the head; one that finished after the head was recorded did.
  if (facts.status === "running" || facts.status === "starting") return null;
  if (facts.finishedAt !== null && Date.parse(facts.finishedAt) > Date.parse(facts.recorded.at)) return null;
  const first = recorded.pr?.head ?? recorded.heads?.find((h) => h.head)?.head ?? "";
  return { reviewId, head: heads.join(","), short: first.slice(0, 7) };
}

/**
 * The recommendation a Review ask's Merge carries: recommended, with the
 * reason, only while the approving review's head is the task's head.
 */
export function mergeRecommendation(facts: ReviewFacts): { recommended: boolean; because: string } {
  const approval = currentApproval(facts);
  return approval
    ? { recommended: true, because: `its independent review approved this head (${approval.short})` }
    : { recommended: false, because: "" };
}

/** What changes the recommendation, for the mirror's per-task cache key: review id, verdict and reviewed head. */
export function reviewKey(facts: ReviewFacts): string {
  const approval = currentApproval(facts);
  return JSON.stringify([facts.review?.text ?? null, facts.recorded?.at ?? null, approval?.reviewId ?? null, approval?.head ?? null]);
}

/** Read a task's review facts from Harbormaster's store. */
export function reviewFacts(
  store: { latestEvent(taskId: string, kind: string): { text: string; at: string } | null },
  task: Pick<Task, "id" | "status" | "finishedAt">,
): ReviewFacts {
  const review = store.latestEvent(task.id, "review");
  const recorded = store.latestEvent(task.id, "review-head");
  return {
    review: review && { text: review.text, at: review.at },
    recorded: recorded && { text: recorded.text, at: recorded.at },
    status: task.status,
    finishedAt: task.finishedAt,
  };
}

/**
 * Ship asks whose recommendation no longer fits the work: a task it names
 * ran a turn after the ask was raised, or runs one now, so its commits moved
 * from what the asker recommended (a review it cited no longer covers them).
 * The card shows no recommendation for them; the asker's words stay as they
 * were, and a new ask carries a new one.
 */
export function staleRecommendations(
  asks: readonly Ask[],
  facts: (taskId: string) => Pick<Task, "status" | "finishedAt"> | null,
): string[] {
  return asks
    .filter((ask) => (ask.state === "open" || ask.state === "confirming") && ask.scope?.actionClass === "ship")
    .filter((ask) =>
      ask.scope!.targets.some((id) => {
        const task = facts(id);
        if (!task) return false;
        if (task.status === "running" || task.status === "starting") return true;
        return task.finishedAt !== null && Date.parse(task.finishedAt) > Date.parse(ask.createdAt);
      }),
    )
    .map((ask) => ask.id);
}
