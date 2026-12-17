// Ships on their way: boat_ship (src/tools.ts), `bb boat task ship`
// (src/cli.ts), the chief's ship on the owner's words (team_owner_approve,
// src/team/chief-consent.ts) and the owner's Ship click (src/rpc.ts). One
// ship per task at a time: another one for it says "already shipping"
// instead of starting a second run. Each is recorded (ship_jobs) until it
// ends, so a ship a plugin restart cut off is reported at the next start
// ("interrupted, ship again") instead of leaving its chat waiting for an
// outcome that never comes.
//
// A ship can take longer than an agent's tool call lives: waking its
// sandbox, a Team grant's 30-second hold, the checks the plugin runs first
// (auto-ship, or the owner's OK in the chief's chat: ShipConsent.runsChecks)
// for half an hour, the push. So every ship that boat_ship or the chief
// starts checks its guard in the caller's turn, as before, then goes on
// here in the background and the call returns at once: the sandbox, the
// hold, the checks and the push run on the same path with every gate, final
// check and consent rule unchanged (the guard's beforeShip,
// BoatService.shipTask, then its ran or failed), and one more: a task closed
// or discarded meanwhile ships nothing. The outcome is posted to the task's
// orchestrator chat; one that didn't ship also goes to Your move with a push
// notice, as an auto-ship failure does. (The owner's Ship click already runs
// apart from its request, and tells its own outcome in the task's chats.)
import type Database from "better-sqlite3";
import { describeClose } from "./close-outcome.ts";
import type { Runtime } from "./runtime.ts";
import { TaskError, type BoatService } from "./service.ts";
import type { Task } from "./store.ts";
import { shipConsent, shippedBefore, shippedEvidence, type ShipConsent, type ShippedRepo } from "./team/consent.ts";

/**
 * Whose OK a ship goes under: auto (the auto-ship policy), chief (the
 * owner's OK in the chief's chat), chat (their own OK in the task's chat or a
 * Team grant from their tray), owner (their Ship click and its confirmation).
 */
export type ShipSource = "auto" | "chief" | "chat" | "owner";

export interface ShipJob {
  taskId: string;
  title: string;
  /** Where its outcome goes: the task's orchestrator chat (an owner's Ship click: the chat its confirmation is in). */
  threadId: string | null;
  source: ShipSource;
  /** boat_ship returned at once; the outcome is posted when it ends. */
  background: boolean;
  /** checking: the guard, the checks and the hold, before anything is pushed; pushing: the push has started. */
  phase: "checking" | "pushing";
  /** The owner's approval in the chief's chat it ships under, if any (the owner's newer words there retire it). */
  approvalId?: string | null;
  baseBranch: string | null;
  startedAt: string;
}

export interface ShipJobsDeps {
  db: () => Database.Database;
  /** Aborted when the plugin unloads: a ship still running then is left recorded, for the next start to report. */
  lifecycle: AbortSignal;
  task(id: string): Task | null;
  /** Post a [boat] message into a chat (runtime.tellOrchestrator). */
  tell(threadId: string, text: string): Promise<void>;
  /** A ship that didn't ship, in Your move with a push notice (AutoShip.shipFailed); absent without auto delivery. */
  failed?(task: Task, reason: string, by: "plugin" | "chief" | "chat", since: string): void;
  /** A line in the task's history. */
  event(taskId: string, kind: string, text: string): void;
  /** What the task's history says it shipped since `since` (its "shipped" line), or null. */
  shipped?(taskId: string, since: string): string | null;
  changed(): void;
  warn(message: string): void;
  now?(): number;
}

let recoveryDelayMs = 5_000;
/**
 * How long after the plugin starts it reports the ships its last run left
 * unfinished (recoverSoon): on a reload bb may start this run before it
 * unloads the last one, and a ship that ends in between is no leftover.
 */
export function setShipRecoveryDelayForTests(ms: number): void {
  recoveryDelayMs = ms;
}

const message = (error: unknown) => (error instanceof Error ? error.message : String(error));
const plural = (n: number) => `${n} commit${n === 1 ? "" : "s"}`;
/** The audit's `by` for a failed ship: the plugin's own (auto), the chief's chat, else the owner's own OK. */
const auditBy = (source: ShipSource): "plugin" | "chief" | "chat" => (source === "auto" ? "plugin" : source === "chief" ? "chief" : "chat");

/** A running job's own handles, never recorded: its stop, its end, and why it was replaced (supersede). */
interface JobControl {
  cancel: AbortController | null;
  ended: Promise<void>;
  end(): void;
  superseded: string | null;
}

export class ShipJobs {
  private readonly deps: ShipJobsDeps;
  private readonly jobs = new Map<string, ShipJob>();
  private readonly controls = new WeakMap<ShipJob, JobControl>();

  constructor(deps: ShipJobsDeps) {
    this.deps = deps;
  }

  /** The plugin's lifetime: a background ship stops with it (and is reported at the next start). */
  get lifecycle(): AbortSignal {
    return this.deps.lifecycle;
  }

  private now(): number {
    return this.deps.now?.() ?? Date.now();
  }

  /** The ship on its way for this task, or null. */
  running(taskId: string): ShipJob | null {
    return this.jobs.get(taskId) ?? null;
  }

  /** What another ship of a task that's already shipping says. */
  busyText(job: ShipJob): string {
    const started = new Date(job.startedAt);
    const minutes = Math.max(0, Math.round((this.now() - started.getTime()) / 60_000));
    const when = `${started.toISOString().slice(11, 16)} UTC, ${minutes < 1 ? "less than a minute" : `${minutes} min`} ago`;
    // A background ship and the owner's click post their outcome to the task's chats.
    const told = job.background || job.source === "owner" ? " You'll be told the outcome; don't ship it again meanwhile." : "";
    return `Already shipping, started ${when}.${told}`;
  }

  /**
   * Start recording a ship of `task`; null when one is already on its way
   * (running() says which). `cancel`: what stops it when a newer approval
   * replaces it (supersede).
   */
  begin(task: Task, input: { source: ShipSource; background: boolean; threadId: string | null; approvalId?: string | null; cancel?: AbortController }): ShipJob | null {
    if (this.jobs.has(task.id)) return null;
    const job: ShipJob = {
      taskId: task.id,
      title: task.title,
      threadId: input.threadId,
      source: input.source,
      background: input.background,
      phase: "checking",
      baseBranch: task.baseBranch,
      startedAt: new Date(this.now()).toISOString(),
      ...(input.approvalId ? { approvalId: input.approvalId } : {}),
    };
    let end!: () => void;
    const ended = new Promise<void>((resolve) => {
      end = resolve;
    });
    this.controls.set(job, { cancel: input.cancel ?? null, ended, end, superseded: null });
    this.jobs.set(task.id, job);
    this.save(job);
    this.deps.changed();
    return job;
  }

  /** The push starts now: past the guard, its checks and its hold. */
  pushing(job: ShipJob): void {
    if (this.jobs.get(job.taskId) !== job) return;
    job.phase = "pushing";
    this.save(job);
  }

  /**
   * Stop a ship whose approval no longer holds (the owner's newer words in
   * the chief's chat retired it, so it would refuse at its final gate
   * anyway), and wait for it to end: a ship under their newer OK replaces it.
   * Its chat is told it was replaced, not that it failed.
   */
  async supersede(job: ShipJob, why: string): Promise<void> {
    const control = this.controls.get(job);
    if (!control || this.jobs.get(job.taskId) !== job) return;
    control.superseded = why;
    control.cancel?.abort(new Error(why));
    await control.ended;
  }

  /** Was this job replaced (supersede)? */
  superseded(job: ShipJob): boolean {
    return (this.controls.get(job)?.superseded ?? null) !== null;
  }

  /** It ended (shipped, refused or failed). One the plugin's unloading stopped stays recorded: the next start reports it. */
  end(job: ShipJob): void {
    if (this.jobs.get(job.taskId) !== job) return;
    this.jobs.delete(job.taskId);
    this.controls.get(job)?.end();
    if (!this.deps.lifecycle.aborted) {
      try {
        // Its own row only: on a reload, the next run may have one of its own for this task.
        this.deps.db().prepare(`DELETE FROM ship_jobs WHERE task_id = ? AND started_at = ?`).run(job.taskId, job.startedAt);
      } catch (error) {
        this.deps.warn(`ship record ${job.taskId}: ${message(error)}`);
      }
      this.deps.changed();
    }
  }

  /**
   * A ship that runs in the caller's call (boat_ship without checks, the
   * owner's Ship click), recorded while it runs. `run` gets the hook to call
   * when its push starts (wrapBeforeShip). Refuses when the task is already
   * shipping.
   */
  async track<T>(task: Task, input: { source: ShipSource; threadId: string | null }, run: (job: ShipJob) => Promise<T>): Promise<T> {
    const job = this.begin(task, { ...input, background: false });
    if (job === null) throw new TaskError(this.busyText(this.running(task.id)!), "ship_in_progress");
    try {
      return await run(job);
    } finally {
      this.end(job);
    }
  }

  /**
   * A guard's beforeShip (or none), with the job marked as pushing once it
   * passed: nothing more is awaited, so its last word (`live`, which
   * BoatService.shipTask calls after it) still comes right before the push.
   * A background ship also refuses if its task was closed or discarded
   * while its checks ran: no caller's turn is waiting on it to stop it.
   */
  wrapBeforeShip<A extends unknown[], R>(job: ShipJob, beforeShip: ((current: Task, ...rest: A) => Promise<R>) | undefined): (current: Task, ...rest: A) => Promise<R | undefined> {
    return async (current, ...rest) => {
      const checked = beforeShip ? await beforeShip(current, ...rest) : undefined;
      const now = job.background ? this.deps.task(job.taskId) : null;
      if (now && (now.status === "done" || now.status === "cancelled"))
        throw new TaskError(`Not shipped: task ${job.taskId} was ${now.status === "done" ? "closed" : "cancelled"} while its checks ran, and nothing was pushed.`, "task_closed");
      this.pushing(job);
      return checked;
    };
  }

  /** How long a ship with checks to this repo and base took last (ms), or null when none has. */
  estimate(task: Pick<Task, "repo" | "baseBranch">): number | null {
    const key = timeKey(task);
    if (key === null) return null;
    try {
      const row = this.deps.db().prepare(`SELECT ms FROM ship_times WHERE key = ?`).get(key) as { ms?: unknown } | undefined;
      return typeof row?.ms === "number" && row.ms > 0 ? row.ms : null;
    } catch {
      return null;
    }
  }

  /** A ship with checks that ran them to the end (shipped, or its checks failed): how long it took, for the next one's estimate. */
  noteTime(task: Pick<Task, "repo" | "baseBranch">, ms: number): void {
    const key = timeKey(task);
    if (key === null || !(ms > 0)) return;
    try {
      this.deps
        .db()
        .prepare(`INSERT INTO ship_times (key, ms, at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET ms = excluded.ms, at = excluded.at`)
        .run(key, Math.round(ms), new Date(this.now()).toISOString());
    } catch (error) {
      this.deps.warn(`ship time ${key}: ${message(error)}`);
    }
  }

  /**
   * A background ship's outcome, where it goes: the task's orchestrator chat,
   * and when it didn't ship, Your move with a push notice and the task's
   * history. The plugin unloading isn't an outcome: the next start reports
   * that one (recover).
   */
  async settle(job: ShipJob, outcome: { ok: true; text: string } | { ok: false; error: unknown }): Promise<void> {
    if (this.deps.lifecycle.aborted) return;
    const what = `task ${job.taskId} "${job.title}"`;
    if (outcome.ok) {
      await this.post(job, `[boat] Shipped ${what}: ${outcome.text}`);
      return;
    }
    // Replaced by a ship under the owner's newer OK: not a failure to report.
    const replaced = this.controls.get(job)?.superseded ?? null;
    if (replaced !== null) {
      const text = `The earlier ship of ${what} stopped before it pushed anything: ${replaced}.`;
      this.deps.event(job.taskId, "ship-replaced", text);
      await this.post(job, `[boat] ${text}`);
      return;
    }
    const reason = message(outcome.error).replace(/^Not shipped: /, "");
    const hint = outcome.error instanceof TaskError && outcome.error.hint ? ` ${outcome.error.hint}` : "";
    // Repos that landed before a later one failed did ship.
    const landed = shippedBefore(outcome.error);
    if (landed.length > 0) {
      this.notShipped(job, `Shipped part of it (${landedText(landed)}), then it stopped: ${reason}`, "ship-failed");
      await this.post(job, `[boat] Shipped part of ${what} (${landedText(landed)}), then it stopped: ${reason}${hint}`);
      return;
    }
    this.notShipped(job, `Not shipped: ${reason}`, "ship-failed");
    await this.post(job, `[boat] Not shipped: ${what}: ${reason}${hint}`);
  }

  /**
   * At the plugin's start: a ship the last run left recorded was cut off by a
   * restart. Each is reported where its outcome would have gone, in Your move
   * and in its task's history: interrupted, ship again. Returns how many.
   */
  async recover(): Promise<number> {
    let rows: { task_id: string; data: string }[];
    try {
      rows = this.deps.db().prepare(`SELECT task_id, data FROM ship_jobs ORDER BY started_at`).all() as { task_id: string; data: string }[];
    } catch (error) {
      this.deps.warn(`ship records: ${message(error)}`);
      return 0;
    }
    const left: ShipJob[] = [];
    for (const row of rows) {
      // A ship started in this run has its own row now.
      if (this.jobs.has(row.task_id)) continue;
      this.deps.db().prepare(`DELETE FROM ship_jobs WHERE task_id = ?`).run(row.task_id);
      try {
        left.push(JSON.parse(row.data) as ShipJob);
      } catch {
        this.deps.warn(`ship record ${row.task_id} is unreadable`);
      }
    }
    for (const job of left) {
      // Cut off after its push landed (closing the task, say): it shipped.
      const shipped = job.phase === "pushing" ? (this.deps.shipped?.(job.taskId, job.startedAt) ?? null) : null;
      if (shipped !== null) {
        await this.post(job, `[boat] Shipped task ${job.taskId} "${job.title}" before Harbormaster restarted: ${shipped.split("; approved")[0]}.`);
        continue;
      }
      const text = interruptedText(job);
      this.notShipped(job, text, "ship-interrupted");
      await this.post(job, `[boat] ${text}`);
    }
    if (left.length > 0) this.deps.changed();
    return left.length;
  }

  /** recover, once the last run has had time to unload (setShipRecoveryDelayForTests); never if this one unloads first. */
  recoverSoon(): void {
    const timer = setTimeout(() => {
      this.deps.lifecycle.removeEventListener("abort", stop);
      void this.recover().catch((error: unknown) => this.deps.warn(`interrupted ships: ${message(error)}`));
    }, recoveryDelayMs);
    const stop = () => clearTimeout(timer);
    this.deps.lifecycle.addEventListener("abort", stop, { once: true });
  }

  private notShipped(job: ShipJob, detail: string, kind: string): void {
    try {
      this.deps.event(job.taskId, kind, detail);
      const task = this.deps.task(job.taskId);
      if (task) this.deps.failed?.(task, detail, auditBy(job.source), job.startedAt);
    } catch (error) {
      this.deps.warn(`ship outcome ${job.taskId}: ${message(error)}`);
    }
  }

  private async post(job: ShipJob, text: string): Promise<void> {
    const threadId = job.threadId ?? this.deps.task(job.taskId)?.orchestratorThreadId ?? null;
    if (threadId === null) return;
    await this.deps.tell(threadId, text).catch((error: unknown) => this.deps.warn(`ship outcome ${job.taskId}: ${message(error)}`));
  }

  private save(job: ShipJob): void {
    try {
      this.deps
        .db()
        .prepare(`INSERT INTO ship_jobs (task_id, data, started_at) VALUES (?, ?, ?) ON CONFLICT(task_id) DO UPDATE SET data = excluded.data, started_at = excluded.started_at`)
        .run(job.taskId, JSON.stringify(job), job.startedAt);
    } catch (error) {
      this.deps.warn(`ship record ${job.taskId}: ${message(error)}`);
    }
  }
}

/** The key a ship's time is kept under: its repo and base branch. */
function timeKey(task: Pick<Task, "repo" | "baseBranch">): string | null {
  return task.repo && task.baseBranch ? `${task.repo.toLowerCase()}@${task.baseBranch}` : null;
}

/** What a ship a restart cut off says: whether anything may have landed, and to ship again. */
export function interruptedText(job: Pick<ShipJob, "taskId" | "title" | "phase" | "baseBranch">): string {
  const what = `task ${job.taskId} "${job.title}"`;
  const base = job.baseBranch ?? "its base branch";
  return job.phase === "pushing"
    ? `Ship of ${what} was interrupted: Harbormaster restarted while it was pushing to ${base}, so some of it may have landed. Check ${base}, then ship again.`
    : `Ship of ${what} was interrupted: Harbormaster restarted before it pushed anything. Ship again.`;
}

/** "checks running (about 33 min)", "a 30 s hold first so the owner can cancel it", or nothing: what a ship does before its push. */
export function startedWhat(kind: { checks: boolean; estimateMs?: number | null; holdMs?: number | null }): string {
  if (kind.checks) return `checks running${kind.estimateMs ? ` (about ${Math.max(1, Math.round(kind.estimateMs / 60_000))} min)` : ""}`;
  if (kind.holdMs) return `a ${Math.max(1, Math.round(kind.holdMs / 1000))} s hold first so the owner can cancel it`;
  return "";
}

/** What boat_ship says when it starts a ship in the background. */
export function startedText(kind: { checks: boolean; estimateMs?: number | null; holdMs?: number | null }): string {
  const what = startedWhat(kind);
  return `Ship started${what ? `: ${what}` : ""}, you'll be told the outcome. A [boat] message in this chat brings it: don't poll, and don't ship it again meanwhile.`;
}

/** What landed, in a line: "2 commits to main (abc1234), 1 commit to main (def5678)". */
function landedText(shipped: readonly ShippedRepo[]): string {
  return shipped.map((entry) => `${plural(entry.commits)} to ${entry.baseBranch} (${entry.sha.slice(0, 7)})`).join(", ");
}

/** The lines a ship's result reads as. */
function shippedLines(shipped: readonly { commits: number; baseBranch: string; sha: string }[]): string[] {
  return shipped.map((entry) => `Shipped ${plural(entry.commits)} to ${entry.baseBranch} (${entry.sha.slice(0, 7)}).`);
}

export type ShipCall =
  | { kind: "shipped"; text: string; result: Awaited<ReturnType<BoatService["shipTask"]>>; keptBecause: string | null }
  | { kind: "started"; text: string; job: ShipJob; estimateMinutes: number | null }
  | { kind: "already"; text: string; job: ShipJob };

/**
 * boat_ship and `bb boat task ship` on a push task: the guard now, in the
 * caller's turn (src/team/consent.ts shipConsent), then the ship, which goes
 * on in the background while this returns at once. A task already shipping
 * starts nothing. (Without the registry, in tests that don't wire it, it
 * ships in this call.)
 */
export async function shipFromChat(runtime: Runtime, input: { threadId: string | null | undefined; task: Task; keepOpen: boolean; signal?: AbortSignal }): Promise<ShipCall> {
  const { service } = runtime;
  const ships = runtime.ships ?? null;
  const { task } = input;
  const busy = ships?.running(task.id);
  if (busy) return { kind: "already", text: ships!.busyText(busy), job: busy };
  // While the guard is read, a stop of the caller's turn stops it, as before.
  const turn = new AbortController();
  const follow = () => turn.abort(input.signal?.reason);
  if (input.signal?.aborted) follow();
  else input.signal?.addEventListener("abort", follow, { once: true });
  // A ship under an approval the owner's newer words retired is stopped for the one under their newer OK (supersede).
  const cancel = new AbortController();
  const signal = ships ? AbortSignal.any([turn.signal, cancel.signal, ships.lifecycle]) : turn.signal;
  try {
    const check = await shipConsent(runtime, input.threadId, task, signal);
    if (!check.ok) {
      throw new TaskError(`Not shipped: ${check.reason}.`, "approval_required", check.hint ?? "Ship only when the user tells you to in this chat, or ask them to click Ship on the overview.");
    }
    // The caller's turn stopped while the guard was read: nothing starts.
    if (turn.signal.aborted) throw new TaskError("Not shipped: it was stopped before it started, and nothing was pushed.", "cancelled");
    if (ships === null) return await shipHere(runtime, task, check, input.keepOpen, signal, null);
    const source: ShipSource = check.runsChecks ? (check.runsChecks.by === "chief" ? "chief" : "auto") : "chat";
    const checks = check.runsChecks !== undefined;
    // What would refuse it at once refuses it now, not later (a chat task's status read fresh, as shipTask reads it).
    service.assertShippable(await service.refreshChatTask(task.id));
    const job = ships.begin(task, { source, background: true, threadId: task.orchestratorThreadId ?? input.threadId ?? null, approvalId: check.approvalId ?? null, cancel });
    if (job === null) {
      const other = ships.running(task.id)!;
      return { kind: "already", text: ships.busyText(other), job: other };
    }
    // From here the ship is the plugin's: the caller's turn ends now, and stopping it no longer stops the ship.
    input.signal?.removeEventListener("abort", follow);
    const estimate = checks ? ships.estimate(task) : null;
    runInBackground(runtime, job, task, check, { keepOpen: input.keepOpen, signal });
    return {
      kind: "started",
      text: startedText({ checks, estimateMs: estimate, holdMs: check.holdMs ?? null }),
      job,
      estimateMinutes: estimate === null ? null : Math.max(1, Math.round(estimate / 60_000)),
    };
  } finally {
    input.signal?.removeEventListener("abort", follow);
  }
}

/** The ship itself, as boat_ship always ran it: shipTask under the guard's beforeShip, then its ran, or its failed. */
async function shipNow(runtime: Runtime, task: Task, check: Extract<ShipConsent, { ok: true }>, keepOpen: boolean, signal: AbortSignal, job: ShipJob | null) {
  const ships = runtime.ships;
  const beforeShip = job && ships ? ships.wrapBeforeShip(job, check.beforeShip) : check.beforeShip;
  // A ship under the owner's own OK shows in Your move once it lands ("Shipped with your OK"), as auto-ship's and
  // the chief's ships do through their own guards' ran and failed.
  const shownWithOk = (shipped: readonly ShippedRepo[]) => {
    if (check.ownerOk && shipped.length > 0) runtime.autoShip?.shippedWithOk(task, shipped, check.ownerOk);
  };
  const result = await runtime.service.shipTask(task.id, { keepOpen, approval: check.approval, signal, beforeShip }).catch((error: unknown) => {
    // Repos that landed before a later one failed did ship.
    try {
      shownWithOk(shippedBefore(error));
    } catch (recording) {
      runtime.bb.log.warn(`after shipping part of ${task.id}: ${message(recording)}`);
    }
    check.failed?.(message(error), shippedBefore(error));
    throw error;
  });
  // It shipped: nothing after this makes it "not shipped".
  try {
    check.ran?.(shippedEvidence(result.shipped), result.shipped);
    shownWithOk(result.shipped);
    runtime.changed();
  } catch (error) {
    runtime.bb.log.warn(`after shipping ${task.id}: ${message(error)}`);
  }
  return result;
}

async function shipHere(runtime: Runtime, task: Task, check: Extract<ShipConsent, { ok: true }>, keepOpen: boolean, signal: AbortSignal, job: ShipJob | null): Promise<ShipCall> {
  const result = await shipNow(runtime, task, check, keepOpen, signal, job);
  const outcome = await describeClose(runtime.service, result);
  return { kind: "shipped", text: [...shippedLines(result.shipped), outcome.text].join("\n"), result, keptBecause: outcome.keptBecause };
}

/**
 * A ship begun as a background job (ShipJobs.begin): run it apart from the
 * call that started it, which returns at once, and post its outcome when it
 * ends. `signal`: the one the guard was read with (the plugin's lifetime, and
 * the job's own stop). `shipped`: more to tell once it shipped (the chief's
 * push notice).
 */
export function runInBackground(
  runtime: Runtime,
  job: ShipJob,
  task: Task,
  check: Extract<ShipConsent, { ok: true }>,
  options: { keepOpen: boolean; signal: AbortSignal; shipped?: () => Promise<void> | void },
): void {
  void shipInBackground(runtime, runtime.ships!, job, task, check, options);
}

async function shipInBackground(runtime: Runtime, ships: ShipJobs, job: ShipJob, task: Task, check: Extract<ShipConsent, { ok: true }>, options: { keepOpen: boolean; signal: AbortSignal; shipped?: () => Promise<void> | void }): Promise<void> {
  const started = Date.now();
  // Only a ship with checks that ran them to the end times them for the next one's estimate.
  const timed = check.runsChecks !== undefined;
  try {
    let outcome: { ok: true; text: string } | { ok: false; error: unknown };
    try {
      const result = await shipNow(runtime, task, check, options.keepOpen, options.signal, job);
      if (timed) ships.noteTime(task, Date.now() - started);
      const closed = await describeClose(runtime.service, result).catch(() => null);
      outcome = { ok: true, text: [...shippedLines(result.shipped), closed?.text ?? ""].join(" ").trim() };
    } catch (error) {
      // Checks that ran to the end and failed timed the run too.
      if (timed && !ships.superseded(job) && error instanceof TaskError && error.code === "checks_failed") ships.noteTime(task, Date.now() - started);
      outcome = { ok: false, error };
    }
    // Ended before it's told: the outcome may start a turn that ships it again.
    ships.end(job);
    if (outcome.ok && options.shipped) {
      // It shipped: nothing said after this makes it "not shipped".
      try {
        await options.shipped();
      } catch (error) {
        runtime.bb.log.warn(`after shipping ${task.id}: ${message(error)}`);
      }
    }
    await ships.settle(job, outcome);
  } catch (error) {
    try {
      runtime.bb.log.warn(`background ship ${task.id}: ${message(error)}`);
    } catch {
      // The plugin is gone: nothing left to tell.
    }
  } finally {
    ships.end(job);
  }
}
