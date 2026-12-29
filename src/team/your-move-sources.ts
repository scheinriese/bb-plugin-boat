// Reads Your move's sources from the ledgers that already exist: Team asks
// (the engine), Harbormaster's open decisions and the overview board across
// every orchestrator and project (the same buildBoard and toTaskDto the board
// RPC uses), and the setup checklist bb last showed. Reads only; never starts a
// setup check, never acts.
import { buildBoard, isReady, reviewState } from "../board.ts";
import { toTaskDto } from "../rpc.ts";
import { OPEN_STATUSES, type Task } from "../store.ts";
import type { YourMoveItem } from "../../contract-team.ts";
import type { SetupStatus } from "../providers/boat/setup.ts";
import { AGENTS_URL, ENVIRONMENT_URL } from "../providers/boat/words.ts";
import type { Runtime } from "../runtime.ts";
import type { TeamEngine } from "./engine.ts";
import {
  collectYourMove,
  SIGN_IN_CHECKS,
  type YourMoveAutoShip,
  type YourMoveBlocker,
  type YourMoveSources,
  type YourMoveTask,
} from "./your-move.ts";
import { autoProjectFor } from "../auto-ship.ts";
import { checkProposalViews } from "../check-proposals.ts";
import { finishedAsks, taskWorkFacts } from "./finished-asks.ts";
import { reopenedAsks } from "./relevance.ts";

/** How long an automatic ship stays in Your move (with Undo) or a failed one waits there. */
export const AUTO_SHIP_SHOWN_MS = 24 * 60 * 60_000;

/** Recent automatic ships and merges (not undone), and failures not followed by a ship of the same task (in log order). */
export function readAutoShips(runtime: Pick<Runtime, "service" | "autoShip">, now = Date.now()): YourMoveAutoShip[] {
  const entries = runtime.autoShip?.log.list({ kinds: ["shipped", "merged", "failed"], limit: 100 }) ?? [];
  const recent = entries.filter((entry) => now - Date.parse(entry.at) < AUTO_SHIP_SHOWN_MS && entry.undoneAt === null);
  // Newest first, in the order they were logged. A failure is settled only by a ship or merge of the
  // same task logged after it: by position, never by time, since the repos a failed ship did land are
  // logged just before its failure and can share its timestamp.
  // A ship by any other path settles it too (one by hand after an interrupted ship): the task's history says it shipped since.
  const shippedSince = (entry: (typeof recent)[number]) => {
    const shipped = entry.taskId ? runtime.service.store.latestEvent(entry.taskId, "shipped") : null;
    return shipped !== null && Date.parse(shipped.at) > Date.parse(entry.at);
  };
  return recent
    .filter((entry, index) => entry.kind !== "failed" || (!recent.slice(0, index).some((later) => later.kind !== "failed" && later.taskId === entry.taskId) && !shippedSince(entry)))
    .map((entry) => ({
      id: entry.id,
      kind: entry.kind as YourMoveAutoShip["kind"],
      by: entry.by,
      projectId: entry.projectId,
      taskId: entry.taskId,
      title: entry.title,
      at: entry.at,
      baseBranch: entry.baseBranch,
      head: entry.head,
      prUrl: entry.prUrl,
      reviewTaskId: entry.reviewTaskId,
      detail: entry.detail,
      orchestratorThreadId: entry.taskId ? (runtime.service.store.get(entry.taskId)?.orchestratorThreadId ?? null) : null,
      // What Undo needs (AutoShip.undo): a merge's pull request, or a push's repo, base branch, landed head and the base it went onto.
      undoable: entry.kind === "merged" ? entry.prUrl !== null : entry.kind === "shipped" ? Boolean(entry.repo && entry.baseBranch && entry.landedSha && entry.base) : false,
    }));
}

/** What the owner does about each missing sign-in, as a row title. */
const SIGN_IN_TITLES: Record<string, string> = {
  "signed-in": "Sign in to boat.dev",
  github: "Fix GitHub access for your tasks",
  gh: "Sign in to the GitHub CLI on this computer",
};
/**
 * Coding agents is missing for one of two causes, told apart by where its fix
 * goes: no Claude or ChatGPT login connected (connect one), or logins that
 * are connected but the boat environment hides from sandboxes (nothing to
 * sign in to: the environment lets them through).
 */
const AGENT_TITLES: Record<string, string> = {
  [AGENTS_URL]: "Connect Claude or ChatGPT on boat.dev",
  [ENVIRONMENT_URL]: "Turn on agent logins in your boat.dev environment",
};

/** The setup checklist's missing sign-ins, one blocker each, worded by cause. */
export function setupBlockers(setup: SetupStatus | null): YourMoveBlocker[] {
  return (setup?.checks ?? []).flatMap((check) =>
    check.state === "missing" && SIGN_IN_CHECKS.has(check.id)
      ? [
          {
            key: `blocker:setup:${check.id}`,
            title:
              check.id === "agents"
                ? (AGENT_TITLES[check.fix?.url ?? ""] ?? "Check your coding agents on boat.dev")
                : (SIGN_IN_TITLES[check.id] ?? check.label),
            detail: [check.detail, check.fix?.text].filter(Boolean).join(" "),
            at: setup!.checkedAt,
            open: "sign-in" as const,
            threadId: null,
          },
        ]
      : [],
  );
}

export function readYourMoveSources(
  runtime: Pick<Runtime, "service"> & { setup?: Runtime["setup"]; autoShip?: Runtime["autoShip"]; projects?: Runtime["projects"]; checkProposals?: Runtime["checkProposals"] },
  engine: TeamEngine,
): YourMoveSources {
  const { service } = runtime;
  const tasks = service.store.list({ statuses: OPEN_STATUSES, limit: 1000 });
  const decisions = service.store.decisions({ statuses: ["open"], limit: 1000 });
  const orchestrators = service.store.orchestratorThreadIds();
  const isOrchestrator = (threadId: string) => orchestrators.current.has(threadId);
  const latestReview = (task: Task) =>
    task.role === "implement"
      ? reviewState(service.store.latestEvent(task.id, "review")?.text)
      : null;
  const board = buildBoard({
    tasks,
    decisions,
    latestVerdict: latestReview,
    isOrchestrator,
  });
  // Its project ships automatically now (on or in its hold; a paused one is the owner's again).
  const allProjects = runtime.autoShip && runtime.projects ? runtime.projects.list() : [];
  const autoShipsNow = (task: Task) => {
    const project = runtime.autoShip ? autoProjectFor(allProjects, task) : null;
    const state = project ? runtime.autoShip!.stateOf(project) : "off";
    return state === "on" || state === "starting";
  };
  const rows: YourMoveTask[] = [...board.ready, ...board.running].map((task) => {
    const ready = isReady(task, tasks, latestReview, isOrchestrator);
    const dto = toTaskDto(task, {
      ready,
      latestReview: latestReview(task),
      movingToChat: service.isMovingToChat(task.id),
      publicStatus: service.publicStatus(task, { ready }),
    });
    const status = dto.publicStatus!;
    return {
      id: task.id,
      title: task.title,
      role: task.role,
      threadId: task.threadId,
      orchestratorThreadId: task.orchestratorThreadId,
      projectId: task.boatProject,
      prUrl: task.prUrl,
      baseBranch: task.baseBranch,
      ready: dto.phase === "ready",
      canShip: dto.canShip,
      needsYou: status.needsYou,
      label: status.label,
      reason: status.reason,
      broken: status.status === "broken",
      error: task.error,
      at: task.readyAt ?? task.finishedAt ?? task.updatedAt,
      autoShips: autoShipsNow(task),
    };
  });
  const blockers = setupBlockers(runtime.setup?.last?.() ?? null);
  const asks = engine.store.list("ask");
  return {
    members: engine.store.list("member"),
    asks,
    finishedAsks: finishedAsks(asks, (id) => taskWorkFacts(service.store, id)),
    assignments: engine.store.list("assignment"),
    decisions,
    tasks: rows,
    blockers,
    projects: service.store.orchestrators(),
    autoShips: readAutoShips(runtime),
    retiredRows: engine.store.setting<{ taskId: string; since: string }[]>("retiredRows", []),
    reopenedAsks: [...reopenedAsks(engine)],
    checkProposals: checkProposalViews(runtime).map((proposal) => ({ id: proposal.id, projectId: proposal.projectId, projectName: proposal.projectName, names: proposal.checks.map((check) => check.name), at: proposal.at })),
  };
}

/** Today's reads refresh the setup checklist at most this often (boat's reading is cached as long). */
export const SETUP_REFRESH_MS = 60_000;

/**
 * Refreshes the setup reading the sign-in rows come from, at most once a
 * minute and without waiting on it, so a sign-in fixed elsewhere goes and a
 * new one shows when Today is opened, whether or not the nav badge read setup.
 * `changed` runs when the sign-in rows it gives differ (the page reads again).
 */
export function setupRefresher(
  runtime: { setup?: Runtime["setup"] },
  changed: () => void,
  now: () => number = Date.now,
) {
  let at = -Infinity;
  let running: Promise<void> | null = null;
  const signIns = (status: SetupStatus | null | undefined) =>
    JSON.stringify(
      (status?.checks ?? [])
        .filter((c) => c.state === "missing" && SIGN_IN_CHECKS.has(c.id))
        .map((c) => [c.id, c.detail, c.fix?.text ?? null]),
    );
  return (): Promise<void> | null => {
    const setup = runtime.setup;
    if (!setup?.status || running || now() - at < SETUP_REFRESH_MS) return running;
    at = now();
    const before = signIns(setup.last?.());
    running = setup
      .status({ force: false })
      .then((status) => {
        if (signIns(status) !== before) changed();
      })
      .catch(() => undefined)
      .finally(() => {
        running = null;
      });
    return running;
  };
}

/** A cached reading is reused this long at most, for what changes with time alone (a reset coming due). */
export const YOUR_MOVE_REUSE_MS = 15_000;

/**
 * Your move from every ledger, for Today, the badge and the chief's tile. The
 * sidebar polls it, so a reading is reused until something changes: any
 * runtime.changed() (which also covers what lives only in memory, like a
 * sandbox state seen, a retry or Check again), a store write (this process's
 * or another connection's), a new setup reading, or YOUR_MOVE_REUSE_MS
 * passing. A Harbormaster read that fails leaves Team's own asks, uncached:
 * the Team page and the sidebar poll never break on it.
 */
export function yourMoveReader(
  runtime: Pick<Runtime, "service" | "generation"> & { setup?: Runtime["setup"]; autoShip?: Runtime["autoShip"]; projects?: Runtime["projects"]; checkProposals?: Runtime["checkProposals"] },
  engine: TeamEngine,
  now: () => number = Date.now,
) {
  let last: {
    key: string;
    setup: SetupStatus | null;
    at: number;
    items: YourMoveItem[];
  } | null = null;
  const changes = () => {
    const row = engine.store
      .db()
      .prepare(
        "SELECT total_changes() AS n, (SELECT data_version FROM pragma_data_version) AS v",
      )
      .get() as { n: number; v: number };
    return `${runtime.generation?.() ?? 0}:${row.n}:${row.v}`;
  };
  return () => {
    const setup = runtime.setup?.last?.() ?? null;
    const key = changes();
    if (
      last &&
      last.key === key &&
      last.setup === setup &&
      now() - last.at < YOUR_MOVE_REUSE_MS
    )
      return last.items;
    try {
      const items = collectYourMove(readYourMoveSources(runtime, engine));
      last = { key, setup, at: now(), items };
      return items;
    } catch {
      last = null;
      return engine.yourMove();
    }
  };
}
