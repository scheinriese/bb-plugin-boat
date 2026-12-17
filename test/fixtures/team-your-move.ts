// Your move at 14:30 on the example day (docs/team/EXAMPLE-DAY.md), plus the
// Harbormaster work the Team page used to miss: ready work to ship, a pull
// request to merge, an adopted project decision and a task stopped on an
// expired sign-in. All names are fictional; two projects, three leads.
import { TeamEngine } from "../../src/team/engine.ts";
import {
  collectYourMove,
  type YourMoveSources,
  type YourMoveTask,
} from "../../src/team/your-move.ts";
import { memoryStore } from "../fakes.ts";
import { replayDay } from "./team-day.ts";

const day = (hhmm: string) => `2026-11-26T${hhmm}:00.000Z`;
/** An open task as the overview board sees it: working unless the fields say otherwise. */
export const task = (fields: Partial<YourMoveTask> & Pick<YourMoveTask, "id" | "title">): YourMoveTask => ({
  role: "implement",
  threadId: `chat-${fields.id}`,
  orchestratorThreadId: null,
  projectId: null,
  prUrl: null,
  baseBranch: "main",
  ready: false,
  canShip: false,
  needsYou: false,
  label: "Working",
  reason: null,
  broken: false,
  error: null,
  at: day("14:00"),
  ...fields,
});

/**
 * The extra Harbormaster sources for an engine replayed to 14:30. Adds the
 * Docs lead's adopted decision to the ledger (as the mirror does) and returns
 * every source the runtime would read.
 */
export function yourMoveDay(engine: TeamEngine): YourMoveSources {
  const lead = (name: string) =>
    engine.store.list("member").find((m) => m.name === name)!;
  const web = lead("Web app lead");
  const docs = lead("Docs lead");
  const decision = {
    id: "d_docs_index",
    orchestratorThreadId: docs.homeThreadId,
    question: "Rebuild the docs search index tonight?",
    shortLabel: "Rebuild tonight?",
    taskIds: ["t_docs_search"],
    askedByTaskId: "t_docs_search",
    createdAt: day("13:55"),
  };
  if (!engine.store.list("ask").some((a) => a.legacyDecisionId === decision.id))
    engine.createAsk({
      memberId: docs.id,
      threadId: docs.homeThreadId,
      title: decision.question,
      verb: "Decide",
      unblocks: "Finishing the docs search fix",
      context: decision.question,
      options: [
        {
          id: "0",
          label: "Rebuild tonight",
          effect: "Rebuild the docs search index tonight",
          tier: "contained",
          recommended: true,
        },
        {
          id: "1",
          label: "Wait for the release",
          effect: "Rebuild the docs search index with Docs 2.4",
          tier: "contained",
        },
      ],
      secondary: "Not now",
      legacyDecisionId: decision.id,
    });
  // The ask was created "now"; the decision's own time is when it started waiting.
  const adopted = engine.store
    .list("ask")
    .find((a) => a.legacyDecisionId === decision.id)!;
  engine.store.put("ask", { ...adopted, createdAt: decision.createdAt }, adopted.revision);
  return {
    members: engine.store.list("member"),
    asks: engine.store.list("ask"),
    assignments: engine.store.list("assignment"),
    decisions: [decision],
    projects: [
      { threadId: web.homeThreadId!, projectId: "web", projectName: "Web app" },
      { threadId: docs.homeThreadId!, projectId: "docs", projectName: "Docs site" },
    ],
    tasks: [
      // Ready to ship (push delivery): no Team ask ever covered it.
      task({
        id: "t_before_docs",
        title: "Update the getting started guide",
        orchestratorThreadId: docs.homeThreadId,
        projectId: "docs",
        ready: true,
        canShip: true,
        label: "Ready",
        at: day("14:05"),
      }),
      // A pull request ready to merge, from before Team was on.
      task({
        id: "t_before_checkout",
        title: "Improve checkout validation",
        orchestratorThreadId: web.homeThreadId,
        projectId: "web",
        prUrl: "https://github.com/acme/web/pull/126",
        ready: true,
        label: "Ready",
        at: "2026-11-25T16:00:00.000Z",
      }),
      // Stopped on an expired sign-in: only the owner can sign in again.
      task({
        id: "t_docs_links",
        title: "Check the docs links",
        orchestratorThreadId: docs.homeThreadId,
        projectId: "docs",
        broken: true,
        label: "Broken",
        error: "OAuth token has expired. Please run /login",
        at: day("14:20"),
      }),
      // The docs search fix is named by the adopted decision: one row, the ask.
      task({
        id: "t_docs_search",
        title: "Fix the docs search index",
        orchestratorThreadId: docs.homeThreadId,
        projectId: "docs",
        needsYou: true,
        label: "Needs you",
        reason: decision.question,
        at: day("13:55"),
      }),
      // Still working: nothing waits on the owner.
      task({
        id: "t_pricing",
        title: "Pricing page",
        orchestratorThreadId: web.homeThreadId,
        projectId: "web",
      }),
    ],
    blockers: [],
  };
}

/**
 * The day at `until` with every kind of row: the Team asks, the Docs lead's
 * adopted decision, a Web app decision nobody adopted, ready work to ship and
 * merge, a task stopped on an expired sign-in and a missing boat.dev sign-in.
 */
/** A decision's options as long as boat_needs_you allows them, for the layout. */
export const LONG_OPTIONS = [
  "Short headline",
  "Name every plan and its price, even when it wraps on a phone",
  "Keep the current headline until legal has reviewed the new plans, their prices and the comparison table",
];
/**
 * Checks the Web app lead proposed for its project (fictional), waiting for
 * the owner's words: the tray and Your move show them with their commands and
 * the id the owner says ("Approve checks c_5d0c7a").
 */
export const CHECK_PROPOSAL = {
  id: "c_5d0c7a",
  projectId: "web",
  projectName: "Web app",
  checks: [
    { name: "lint", command: "pnpm lint", repo: "acme/web" },
    { name: "unit", command: "pnpm test:unit --run src/checkout", repo: "acme/web" },
    { name: "e2e", command: "pnpm e2e --grep 'checkout drawer'", repo: "acme/web-e2e" },
  ],
  current: [],
  hash: "5d0c7a1b2e9f4c3d8a6b0e1f2a3b4c5d6e7f8091a2b3c4d5e6f708192a3b4c5d",
  at: "2026-11-26T14:12:00.000Z",
};

export function yourMoveScene(
  until = "14:30",
  { longOptions = false, autoShips = false, chiefShips = false, checks = false }: { longOptions?: boolean; autoShips?: boolean; chiefShips?: boolean; checks?: boolean } = {},
) {
  let now = new Date("2026-11-26T08:00:00Z");
  const engine = new TeamEngine(
    memoryStore().team,
    () => {},
    () => now,
  );
  const replay = replayDay(engine, (v) => (now = new Date(v)), until);
  const member = (name: string) =>
    engine.store.list("member").find((m) => m.name === name)!;
  const day = yourMoveDay(engine);
  const sources: YourMoveSources = {
    ...day,
    decisions: [
      ...day.decisions!,
      {
        id: "d_web_copy",
        orchestratorThreadId: member("Web app lead").homeThreadId,
        question:
          "Which pricing headline should ship with the new plans: the short one, or the one that names every plan and its price?",
        shortLabel: "Pricing headline?",
        taskIds: ["t_pricing"],
        createdAt: "2026-11-26T14:10:00.000Z",
        // The recommendation names the second option: it still goes first.
        options: longOptions
          ? [LONG_OPTIONS[1]!, LONG_OPTIONS[0]!, LONG_OPTIONS[2]!]
          : ["Name every plan", "Short headline"],
        recommendation: "Short headline: it fits on a phone.",
      },
    ],
    // Auto delivery (fictional): both projects ship automatically, so their
    // ready tasks raise no Ship or Merge; two automatic ships with Undo, and
    // one that failed.
    ...(autoShips
      ? {
          tasks: day.tasks!.map((t) => ({ ...t, autoShips: true })),
          autoShips: [
            { id: "as_sticky", kind: "shipped" as const, projectId: "web", taskId: "t_sticky", title: "Sticky header on mobile", at: "2026-11-26T14:18:00.000Z", baseBranch: "main", head: "4f2c9a1e".padEnd(40, "0"), prUrl: null, reviewTaskId: "t_rev_sticky", detail: null, orchestratorThreadId: member("Web app lead").homeThreadId },
            { id: "as_footer", kind: "merged" as const, projectId: "docs", taskId: "t_footer", title: "Footer links on every docs page", at: "2026-11-26T13:40:00.000Z", baseBranch: "main", head: "9b1d7c33".padEnd(40, "0"), prUrl: "https://github.com/acme/docs/pull/214", reviewTaskId: "t_rev_footer", detail: null, orchestratorThreadId: member("Docs lead").homeThreadId },
            { id: "as_cart", kind: "failed" as const, projectId: "web", taskId: "t_cart", title: "Cart drawer totals", at: "2026-11-26T14:22:00.000Z", baseBranch: "main", head: null, prUrl: null, reviewTaskId: "t_rev_cart", detail: "Couldn't ship: the push was refused (main moved on). Nothing was pushed.", orchestratorThreadId: member("Web app lead").homeThreadId },
          ],
        }
      : {}),
    // The owner's OK in the chief's chat (fictional, docs/team/SPEC.md §5.13):
    // "Ship everything that's reviewed" shipped one task and merged another,
    // each with Undo, and their tasks raise no Ship or Merge any more.
    ...(chiefShips
      ? {
          tasks: day.tasks!.filter((t) => t.id !== "t_sticky" && t.id !== "t_footer"),
          autoShips: [
            { id: "as_sticky", kind: "shipped" as const, by: "chief", projectId: "web", taskId: "t_sticky", title: "Sticky header on mobile", at: "2026-11-26T14:18:00.000Z", baseBranch: "main", head: "4f2c9a1e".padEnd(40, "0"), prUrl: null, reviewTaskId: "t_rev_sticky", detail: null, orchestratorThreadId: member("Web app lead").homeThreadId },
            { id: "as_footer", kind: "merged" as const, by: "chief", projectId: "docs", taskId: "t_footer", title: "Footer links on every docs page", at: "2026-11-26T14:18:00.000Z", baseBranch: "main", head: "9b1d7c33".padEnd(40, "0"), prUrl: "https://github.com/acme/docs/pull/214", reviewTaskId: "t_rev_footer", detail: null, orchestratorThreadId: member("Docs lead").homeThreadId },
          ],
        }
      : {}),
    ...(checks
      ? { checkProposals: [{ id: CHECK_PROPOSAL.id, projectId: CHECK_PROPOSAL.projectId, projectName: CHECK_PROPOSAL.projectName, names: CHECK_PROPOSAL.checks.map((check) => check.name), at: CHECK_PROPOSAL.at }] }
      : {}),
    blockers: [
      {
        key: "blocker:setup:signed-in",
        title: "Sign in to boat.dev",
        detail: "Your boat.dev sign-in expired. Sign in again to start tasks.",
        at: "2026-11-26T14:25:00.000Z",
        open: "sign-in",
        threadId: null,
      },
    ],
  };
  const items = collectYourMove(sources);
  return {
    engine,
    replay,
    sources,
    items,
    member,
    now: () => now.getTime(),
    state: () => engine.state(false, items, [], [], checks ? [CHECK_PROPOSAL] : []),
  };
}
