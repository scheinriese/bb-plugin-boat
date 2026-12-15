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
import type { Runtime } from "../runtime.ts";
import type { TeamEngine } from "./engine.ts";
import {
  collectYourMove,
  SIGN_IN_CHECKS,
  type YourMoveBlocker,
  type YourMoveSources,
  type YourMoveTask,
} from "./your-move.ts";

/** What the owner does about each missing sign-in, as a row title. */
const SIGN_IN_TITLES: Record<string, string> = {
  "signed-in": "Sign in to boat.dev",
  agents: "Sign in to a coding agent on boat.dev",
  github: "Fix GitHub access for your tasks",
  gh: "Sign in to the GitHub CLI on this computer",
};

export function readYourMoveSources(
  runtime: Pick<Runtime, "service"> & { setup?: Runtime["setup"] },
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
    };
  });
  const blockers: YourMoveBlocker[] = [];
  const setup = runtime.setup?.last?.() ?? null;
  for (const check of setup?.checks ?? [])
    if (check.state === "missing" && SIGN_IN_CHECKS.has(check.id))
      blockers.push({
        key: `blocker:setup:${check.id}`,
        title: SIGN_IN_TITLES[check.id] ?? check.label,
        detail: [check.detail, check.fix?.text].filter(Boolean).join(" "),
        at: setup!.checkedAt,
        open: "sign-in",
        threadId: null,
      });
  return {
    members: engine.store.list("member"),
    asks: engine.store.list("ask"),
    assignments: engine.store.list("assignment"),
    decisions,
    tasks: rows,
    blockers,
    projects: service.store.orchestrators(),
  };
}

/** A cached reading is reused this long at most: what lives outside the store (a task moving to its chat, a retry) catches up within it. */
export const YOUR_MOVE_REUSE_MS = 15_000;

/**
 * Your move from every ledger, for Today, the badge and the chief's tile. The
 * sidebar polls it, so a reading is reused until the store changes (this
 * process's writes, or another connection's), bb shows a new setup reading,
 * or YOUR_MOVE_REUSE_MS pass. A Harbormaster read that fails leaves Team's
 * own asks, uncached: the Team page and the sidebar poll never break on it.
 */
export function yourMoveReader(
  runtime: Pick<Runtime, "service"> & { setup?: Runtime["setup"] },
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
    return `${row.n}:${row.v}`;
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
