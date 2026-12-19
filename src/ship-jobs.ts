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
import { randomUUID } from "node:crypto";
import type Database from "better-sqlite3";
import { describeClose } from "./close-outcome.ts";
import type { Runtime } from "./runtime.ts";
import { TaskError, type BoatService } from "./service.ts";
import type { Task } from "./store.ts";
import type { ShipPin } from "./providers/types.ts";
import { refusedBeforePush, shipConsent, shippedBefore, shippedEvidence, type ShipConsent, type ShippedRepo } from "./team/consent.ts";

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

let beatMs = 10_000;
/**
 * How often a run of the plugin marks the ships it has on record as still
 * its own (`beat`). A record twelve beats old (two minutes) belongs to a run
 * that's gone (a restart cut its ship off), so a slow event loop doesn't
 * lose a live run its lock. Shortened for tests.
 */
export function setShipHeartbeatForTests(ms: number): void {
  beatMs = ms;
}
const staleMs = () => beatMs * 12;

/** Why a ship of a task can't start now, and when the one in its way started (null: unknown). */
export interface ShipBusy {
  text: string;
  startedAt: string | null;
}

const message = (error: unknown) => (error instanceof Error ? error.message : String(error));
const plural = (n: number) => `${n} commit${n === 1 ? "" : "s"}`;
/** The audit's `by` for a failed ship: the plugin's own (auto), the chief's chat, else the owner's own OK. */
const auditBy = (source: ShipSource): "plugin" | "chief" | "chat" => (source === "auto" ? "plugin" : source === "chief" ? "chief" : "chat");

/**
 * A running job's own handles, never recorded: its stop, its end, and why it
 * was stopped from outside: replaced by a ship under the owner's newer OK
 * (supersede), or its record taken over by another run (lost).
 */
interface JobControl {
  cancel: AbortController;
  ended: Promise<void>;
  end(): void;
  stopped: { kind: "replaced" | "lost"; why: string } | null;
}

/** What a ship says when another run took its record over: nothing was pushed or spent. */
const LOST = "it lost its ship lock to another run of Harbormaster (a reload or restart), which took the task over";

/**
 * The record (ship_jobs) is the lock: one row per task, its primary key, held
 * by one run of the plugin (`instance`, a fresh id per run) and kept alive by
 * that run's heartbeat (`beat`). A new ship claims the task with one INSERT
 * that does nothing on a conflict, so two runs (a reload's two halves, which
 * bb can have up at once) never both start one; a row whose run stopped
 * beating is a ship a restart cut off, taken over with one DELETE … RETURNING
 * (so it's reported once, by whichever run took it) and reported
 * "interrupted" before anything else ships the task.
 */
export class ShipJobs {
  private readonly deps: ShipJobsDeps;
  private readonly jobs = new Map<string, ShipJob>();
  private readonly controls = new WeakMap<ShipJob, JobControl>();
  /** This run of the plugin, as its records name it. */
  private readonly instance = randomUUID();
  private beat: ReturnType<typeof setInterval> | null = null;
  private recheck: ReturnType<typeof setTimeout> | null = null;

  constructor(deps: ShipJobsDeps) {
    this.deps = deps;
    deps.lifecycle.addEventListener(
      "abort",
      () => {
        this.stopBeat();
        if (this.recheck !== null) clearTimeout(this.recheck);
      },
      { once: true },
    );
  }

  /** The plugin's lifetime: a background ship stops with it (and is reported at the next start). */
  get lifecycle(): AbortSignal {
    return this.deps.lifecycle;
  }

  private now(): number {
    return this.deps.now?.() ?? Date.now();
  }

  /** The ship on its way for this task in this run, or null. */
  running(taskId: string): ShipJob | null {
    return this.jobs.get(taskId) ?? null;
  }

  /**
   * Why a new ship of this task can't start now, or null: one on its way in
   * this run, or a record another run still holds (a reload's other half
   * shipping it, or a restart's leftover not yet two minutes without a beat). A record
   * that stopped beating is no obstacle: begin() recovers it first.
   */
  busy(taskId: string): ShipBusy | null {
    const mine = this.jobs.get(taskId);
    if (mine) return { text: this.busyText(mine), startedAt: mine.startedAt };
    const row = this.row(taskId);
    if (row === null || row.instance === this.instance || this.isStale(row)) return null;
    return this.heldText(row);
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
   * Claim the task for a ship and record it; `busy` when a ship of it is on
   * its way here or in another run, or the claim couldn't be written. A
   * record no run holds any longer is recovered first: reported
   * "interrupted" (once) and taken over. `cancel`: what stops it when a
   * newer approval replaces it (supersede).
   */
  begin(task: Task, input: { source: ShipSource; background: boolean; threadId: string | null; approvalId?: string | null; cancel?: AbortController }): { job: ShipJob } | { busy: ShipBusy } {
    const mine = this.jobs.get(task.id);
    if (mine) return { busy: { text: this.busyText(mine), startedAt: mine.startedAt } };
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
    let claimed: boolean;
    let left: ShipJob | null = null;
    try {
      const db = this.deps.db();
      // No run holds it any longer: this run's own (ended, its delete failed) goes quietly, another run's that
      // stopped beating was cut off by a restart and is reported. Only one DELETE gets a row.
      const gone = db
        .prepare(`DELETE FROM ship_jobs WHERE task_id = ? AND (instance IS ? OR beat IS NULL OR beat < ?) RETURNING instance, data`)
        .get(task.id, this.instance, this.now() - staleMs()) as { instance: string | null; data: string } | undefined;
      if (gone && gone.instance !== this.instance) left = parseJob(gone.data);
      // The claim: the task's one row, or nothing if another run has it.
      const inserted = db
        .prepare(`INSERT INTO ship_jobs (task_id, data, started_at, instance, beat) VALUES (?, ?, ?, ?, ?) ON CONFLICT(task_id) DO NOTHING`)
        .run(task.id, JSON.stringify(job), job.startedAt, this.instance, this.now());
      claimed = Number(inserted.changes) === 1;
    } catch (error) {
      this.deps.warn(`ship record ${task.id}: ${message(error)}`);
      return { busy: { text: "Not shipped: Harbormaster couldn't record the ship, so it didn't start one. Try again shortly.", startedAt: null } };
    }
    if (left !== null) void this.reportInterrupted(left);
    if (!claimed) return { busy: this.busy(task.id) ?? { text: "Not shipped: another ship of it is being recorded. Try again shortly.", startedAt: null } };
    let end!: () => void;
    const ended = new Promise<void>((resolve) => {
      end = resolve;
    });
    this.controls.set(job, { cancel: input.cancel ?? new AbortController(), ended, end, stopped: null });
    this.jobs.set(task.id, job);
    this.startBeat();
    this.deps.changed();
    return { job };
  }

  /** The job's own stop (supersede, a lost lock), for a caller that didn't pass one to begin(). */
  signalOf(job: ShipJob): AbortSignal | null {
    return this.controls.get(job)?.cancel.signal ?? null;
  }

  /**
   * Its record is no longer this run's (another run took it over: this run's
   * heartbeat was late past the takeover threshold): stop the ship at once.
   * Its last word refuses it in any case (lastWord), so nothing is pushed and
   * no consent is spent.
   */
  private lose(job: ShipJob): void {
    const control = this.controls.get(job);
    if (!control || control.stopped !== null) return;
    control.stopped = { kind: "lost", why: LOST };
    this.deps.warn(`ship ${job.taskId}: ${LOST}`);
    control.cancel.abort(new Error(LOST));
  }

  /**
   * Move the job to `phase` in its record, only while the record is still
   * this run's: one UPDATE that names the task and this run. Anything but
   * exactly one row means the lock is lost (lose); a database that can't be
   * written refuses too.
   */
  private transition(job: ShipJob, phase: ShipJob["phase"]): boolean {
    const next = { ...job, phase };
    let changes: number;
    try {
      changes = Number(this.deps.db().prepare(`UPDATE ship_jobs SET data = ?, beat = ? WHERE task_id = ? AND instance = ?`).run(JSON.stringify(next), this.now(), job.taskId, this.instance).changes);
    } catch (error) {
      this.deps.warn(`ship record ${job.taskId}: ${message(error)}`);
      return false;
    }
    if (changes !== 1) {
      this.lose(job);
      return false;
    }
    job.phase = phase;
    return true;
  }

  /**
   * The ship's own last word, right before its push and in the same
   * synchronous step as its guard's (which spends consent), ahead of it: the
   * job wasn't stopped, a background ship's task is still open, and the
   * record moves to pushing only while it's still this run's. Anything else
   * refuses, with nothing pushed and nothing spent.
   */
  private lastWord(job: ShipJob): void {
    const stopped = this.controls.get(job)?.stopped ?? null;
    if (stopped?.kind === "lost") throw new TaskError(`Not shipped: ${LOST}, and nothing was pushed.`, "ship_lock_lost");
    if (stopped !== null) throw new TaskError(`Not shipped: ${stopped.why}, and nothing was pushed.`, "cancelled");
    // No caller's turn waits on a background ship to stop it: one closed or discarded meanwhile doesn't ship.
    const now = job.background ? this.deps.task(job.taskId) : null;
    if (now && (now.status === "done" || now.status === "cancelled"))
      throw new TaskError(`Not shipped: task ${job.taskId} was ${now.status === "done" ? "closed" : "cancelled"} while its checks ran, and nothing was pushed.`, "task_closed");
    if (!this.transition(job, "pushing")) {
      const lost = this.controls.get(job)?.stopped?.kind === "lost";
      throw new TaskError(`Not shipped: ${lost ? LOST : "Harbormaster couldn't record that the push starts"}, and nothing was pushed.`, lost ? "ship_lock_lost" : "ship_check_failed");
    }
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
    control.stopped ??= { kind: "replaced", why };
    control.cancel.abort(new Error(why));
    await control.ended;
  }

  /** Was this job stopped from outside (replaced, or its lock lost)? */
  stoppedFromOutside(job: ShipJob): boolean {
    return (this.controls.get(job)?.stopped ?? null) !== null;
  }

  /** It ended (shipped, refused or failed). One the plugin's unloading stopped stays recorded: the next start reports it. */
  end(job: ShipJob): void {
    if (this.jobs.get(job.taskId) !== job) return;
    this.jobs.delete(job.taskId);
    this.controls.get(job)?.end();
    if (this.jobs.size === 0) this.stopBeat();
    if (!this.deps.lifecycle.aborted) {
      try {
        // Its own row only: on a reload, the next run may have one of its own for this task.
        this.deps.db().prepare(`DELETE FROM ship_jobs WHERE task_id = ? AND instance = ?`).run(job.taskId, this.instance);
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
    const claim = this.begin(task, { ...input, background: false });
    if ("busy" in claim) throw new TaskError(claim.busy.text, "ship_in_progress");
    const { job } = claim;
    try {
      return await run(job);
    } finally {
      this.end(job);
    }
  }

  /**
   * A guard's beforeShip (or none), whose result's last word (`live`, which
   * BoatService.shipTask calls right before the push with nothing awaited in
   * between) runs the ship's own first (lastWord: still this run's lock, the
   * record moved to pushing) and then the guard's, which spends its consent.
   * A guard's last word that refuses moves the record back.
   */
  wrapBeforeShip<A extends unknown[]>(
    job: ShipJob,
    beforeShip: ((current: Task, ...rest: A) => Promise<void | { pin?: ShipPin[]; live?: () => void }>) | undefined,
  ): (current: Task, ...rest: A) => Promise<{ pin?: ShipPin[]; live: () => void }> {
    return async (current, ...rest) => {
      const checked = beforeShip ? await beforeShip(current, ...rest) : undefined;
      const guard = checked ?? undefined;
      return {
        ...(guard?.pin !== undefined ? { pin: guard.pin } : {}),
        live: () => {
          this.lastWord(job);
          try {
            guard?.live?.();
          } catch (error) {
            this.transition(job, "checking");
            throw error;
          }
        },
      };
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
    // Replaced by a ship under the owner's newer OK, or taken over by another run (which reports it): not a
    // failure for the owner to act on here.
    const stopped = this.controls.get(job)?.stopped ?? null;
    if (stopped !== null) {
      const text = stopped.kind === "lost" ? `The ship of ${what} stopped before it pushed anything: ${stopped.why}.` : `The earlier ship of ${what} stopped before it pushed anything: ${stopped.why}.`;
      this.deps.event(job.taskId, stopped.kind === "lost" ? "ship-lock-lost" : "ship-replaced", text);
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
   * Report the ships runs of the plugin left on record and no longer hold
   * (two minutes without a beat: a restart cut them off), each taken over with
   * one DELETE … RETURNING, so it's reported once: where its outcome would
   * have gone, in Your move and in its task's history ("interrupted, ship
   * again"). Records another run still beats for (a reload's other half, or
   * a run that just stopped) are looked at again once they could have gone
   * stale. Returns how many it reported.
   */
  async recover(): Promise<number> {
    let left: ShipJob[] = [];
    let held = 0;
    try {
      const db = this.deps.db();
      const rows = db
        .prepare(`DELETE FROM ship_jobs WHERE instance IS NOT ? AND (beat IS NULL OR beat < ?) RETURNING task_id, data`)
        .all(this.instance, this.now() - staleMs()) as { task_id: string; data: string }[];
      left = rows.map((row) => parseJob(row.data)).filter((job): job is ShipJob => job !== null);
      if (left.length < rows.length) this.deps.warn(`${rows.length - left.length} ship record(s) were unreadable`);
      held = Number((db.prepare(`SELECT COUNT(*) AS n FROM ship_jobs WHERE instance IS NOT ?`).get(this.instance) as { n: number | bigint }).n);
    } catch (error) {
      this.deps.warn(`ship records: ${message(error)}`);
      return 0;
    }
    for (const job of left) await this.reportInterrupted(job);
    if (left.length > 0) this.deps.changed();
    if (held > 0) this.recoverLater();
    return left.length;
  }

  /** At the plugin's start: recover what the last run left, now and until no other run's record is left. */
  recoverSoon(): void {
    void this.recover().catch((error: unknown) => this.deps.warn(`interrupted ships: ${message(error)}`));
  }

  private recoverLater(): void {
    if (this.recheck !== null || this.deps.lifecycle.aborted) return;
    this.recheck = setTimeout(() => {
      this.recheck = null;
      this.recoverSoon();
    }, staleMs() + beatMs);
    this.recheck.unref?.();
  }

  /** A ship a restart cut off: where its outcome would have gone, Your move and its history; or, if its push landed, that it shipped. */
  private async reportInterrupted(job: ShipJob): Promise<void> {
    try {
      // Cut off after its push landed (closing the task, say): it shipped.
      const shipped = job.phase === "pushing" ? (this.deps.shipped?.(job.taskId, job.startedAt) ?? null) : null;
      if (shipped !== null) {
        await this.post(job, `[boat] Shipped task ${job.taskId} "${job.title}" before Harbormaster restarted: ${shipped.split("; approved")[0]}.`);
        return;
      }
      const text = interruptedText(job);
      this.notShipped(job, text, "ship-interrupted");
      await this.post(job, `[boat] ${text}`);
    } catch (error) {
      this.deps.warn(`interrupted ship ${job.taskId}: ${message(error)}`);
    }
  }

  /** The task's record, whoever holds it. */
  private row(taskId: string): { instance: string | null; beat: number | null; data: string } | null {
    try {
      const row = this.deps.db().prepare(`SELECT instance, beat, data FROM ship_jobs WHERE task_id = ?`).get(taskId) as { instance: string | null; beat: number | bigint | null; data: string } | undefined;
      return row ? { instance: row.instance, beat: row.beat === null ? null : Number(row.beat), data: row.data } : null;
    } catch {
      return null;
    }
  }

  private isStale(row: { beat: number | null }): boolean {
    return row.beat === null || row.beat < this.now() - staleMs();
  }

  /** What a new ship says when another run holds the task's record. */
  private heldText(row: { data: string }): ShipBusy {
    const job = parseJob(row.data);
    const started = job ? new Date(job.startedAt) : null;
    const when = started && !Number.isNaN(started.getTime()) ? `, started ${started.toISOString().slice(11, 16)} UTC,` : "";
    return {
      text: `Not shipped: a ship of this task${when} is still on record from another run of Harbormaster (a reload or restart): it's finishing there, or it's being recovered and you'll be told it was interrupted. Try again shortly.`,
      startedAt: job?.startedAt ?? null,
    };
  }

  private startBeat(): void {
    if (this.beat !== null || this.deps.lifecycle.aborted) return;
    this.beat = setInterval(() => {
      if (this.jobs.size === 0 || this.deps.lifecycle.aborted) return this.stopBeat();
      // Each job's own record, only while it's still this run's: none means another run took it over.
      for (const job of this.jobs.values()) {
        if (this.controls.get(job)?.stopped) continue;
        let changes: number;
        try {
          changes = Number(this.deps.db().prepare(`UPDATE ship_jobs SET beat = ? WHERE task_id = ? AND instance = ?`).run(this.now(), job.taskId, this.instance).changes);
        } catch (error) {
          this.deps.warn(`ship records: ${message(error)}`);
          continue;
        }
        if (changes !== 1) this.lose(job);
      }
    }, beatMs);
    this.beat.unref?.();
  }

  private stopBeat(): void {
    if (this.beat !== null) clearInterval(this.beat);
    this.beat = null;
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

}

/** A recorded job, or null when it can't be read. */
function parseJob(data: string): ShipJob | null {
  try {
    const job = JSON.parse(data) as ShipJob;
    return typeof job?.taskId === "string" && typeof job.title === "string" ? job : null;
  } catch {
    return null;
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
  | { kind: "already"; text: string; startedAt: string | null };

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
  const busy = ships?.busy(task.id) ?? null;
  if (busy) return { kind: "already", text: busy.text, startedAt: busy.startedAt };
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
    // The claim, checked against every run's records at once: another ship of it anywhere starts nothing.
    const claim = ships.begin(task, { source, background: true, threadId: task.orchestratorThreadId ?? input.threadId ?? null, approvalId: check.approvalId ?? null, cancel });
    if ("busy" in claim) return { kind: "already", text: claim.busy.text, startedAt: claim.busy.startedAt };
    const { job } = claim;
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
    if (check.ownerOk && shipped.length > 0) runtime.autoShip?.shippedWithOk(task, shipped, check.ownerOk, check.shipNote?.() ?? null);
  };
  const result = await runtime.service.shipTask(task.id, { keepOpen, approval: check.approval, signal, beforeShip }).catch((error: unknown) => {
    // Repos that landed before a later one failed did ship.
    try {
      shownWithOk(shippedBefore(error));
    } catch (recording) {
      runtime.bb.log.warn(`after shipping part of ${task.id}: ${message(recording)}`);
    }
    check.failed?.(message(error), shippedBefore(error), refusedBeforePush(error));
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
      if (timed && !ships.stoppedFromOutside(job) && error instanceof TaskError && error.code === "checks_failed") ships.noteTime(task, Date.now() - started);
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
