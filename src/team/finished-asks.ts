// Asks whose work is already done, decided from Harbormaster's own task
// records, never from Team's board projections: a task from before Team was
// turned on has no projection at all, and its ship ask must still leave the
// tray once it ships. The tray, the strip and Your move leave these asks out
// (src/team/your-move.ts, web/team-asks-logic.ts askWorkDone). Nothing here
// closes or retires an ask; that stays with Team's own retirement passes.
import { isMergeAsk, type Ask } from "../../contract-team.ts";
import type { Task } from "../store.ts";

/** What Harbormaster recorded about a task's work. */
export interface TaskWorkFacts {
  status: Task["status"];
  /** When its latest turn finished (null: none has). */
  finishedAt: string | null;
  /** Its latest "shipped" event (commits pushed to its base branch). */
  shippedAt: string | null;
  /** Its latest "merged" event (its pull request merged). */
  mergedAt: string | null;
}

/** The asks that wait on the owner, or wait on a confirm again; closed ones are never shown. */
const WAITING = new Set<Ask["state"]>(["open", "confirming", "verifying", "answered"]);

/**
 * The tasks an ask would ship or merge: a ship ask's scope targets (every
 * one, even when it also names one of them in taskId), or a Review ask's
 * pull request task.
 */
export const askTasks = (ask: Pick<Ask, "taskId" | "scope">): string[] =>
  ask.scope?.actionClass === "ship" ? ask.scope.targets : isMergeAsk(ask) ? [ask.taskId] : [];

/**
 * A task's work is done for an ask raised at `askedAt` when the task was
 * closed (done or cancelled), its pull request merged, or it shipped: since
 * its last turn (as BoatService.shippedSinceLastTurn reads it), or after the
 * ask was raised (the commits it asked about went out; newer ones need a new
 * ask anyway). Unknown tasks are left to the asks' own checks.
 */
export function taskWorkDone(facts: TaskWorkFacts | null, askedAt: string): boolean {
  if (!facts) return false;
  if (facts.status === "done" || facts.status === "cancelled") return true;
  if (facts.mergedAt) return true;
  if (!facts.shippedAt) return false;
  if (Date.parse(facts.shippedAt) >= Date.parse(askedAt)) return true;
  const running = facts.status === "running" || facts.status === "starting";
  return !running && facts.finishedAt !== null && facts.shippedAt >= facts.finishedAt;
}

/**
 * The ids of waiting asks whose every task is done. An answered ask counts
 * only while it can still ask for something (no effect ran yet): an older
 * approval to confirm again. `facts` is read once per task.
 */
export function finishedAsks(asks: readonly Ask[], facts: (taskId: string) => TaskWorkFacts | null): string[] {
  const read = new Map<string, TaskWorkFacts | null>();
  const of = (id: string) => {
    if (!read.has(id)) read.set(id, facts(id));
    return read.get(id)!;
  };
  return asks
    .filter((ask) => WAITING.has(ask.state) && !(ask.state === "answered" && ask.after.ranAt))
    .filter((ask) => {
      const tasks = askTasks(ask);
      return tasks.length > 0 && tasks.every((id) => taskWorkDone(of(id), ask.createdAt));
    })
    .map((ask) => ask.id);
}

/** Read a task's facts from Harbormaster's store. */
export function taskWorkFacts(
  store: { get(id: string): Task | null; latestEvent(taskId: string, kind: string): { at: string } | null },
  taskId: string,
): TaskWorkFacts | null {
  const task = store.get(taskId);
  if (!task) return null;
  return {
    status: task.status,
    finishedAt: task.finishedAt,
    shippedAt: store.latestEvent(task.id, "shipped")?.at ?? null,
    mergedAt: store.latestEvent(task.id, "merged")?.at ?? null,
  };
}
