// Clear all in the tray's Cleanup group (docs/team/SPEC.md §5.14): one tap
// by the owner, after one confirm, lets go of every "Ship or let go" card in
// it, and archives each task's unshipped work first.
//
// Owner-only. A job starts only from the confirmClearAll UI handler, which
// mints the owner's consent for each card (src/owner-consent.ts), and start
// checks every one before anything runs. No agent tool, CLI command or other
// plugin can start one. Only cards in Cleanup right now count: an open "Ship
// or let go" warning that Team adopted, with no due time, no scope and no
// hold, for one open push task. Anything else the input names stays exactly
// as it was.
//
// Each card like this (two archives at a time, then two let-gos at a time):
// 1. hold its decision (one answer at a time, as answerDecision does), so
//    the mirror and the relevance re-check wait;
// 2. archive its work (BoatService.archiveWork), recorded in the manifest,
//    the task's history and the plugin log once verified;
// 3. wait out the Undo window: nothing is let go before it ends;
// 4. check that the card is still the one the owner confirmed;
// 5. answer it with their consent (Confirmed in bb), close its task with
//    discard as the overview's Close does, and answer its decision.
// A card whose archive fails, whose tree is dirty, or that changed meanwhile
// stays, and the card says why. Undo stops every card not let go yet.
// Archives already made stay, which is harmless.
import { randomUUID } from "node:crypto";
import type { Ask, CleanupState } from "../../contract-team.ts";
import type { OwnerConsent } from "../../contract-consent.ts";
import { assertOwnerConsent, type OwnerTap } from "../owner-consent.ts";
import { holdDecision } from "../decision-answers.ts";
import { archiveLine, type ArchiveOutcome, type ArchivedRepo } from "../archive-work.ts";
import { isRetentionWarning } from "./native-ask.ts";
import type { BoatService } from "../service.ts";
import type { Decision, Task } from "../store.ts";
import type { TeamEngine } from "./engine.ts";

/** The Undo window: nothing is let go before it ends. */
export const CLEAR_ALL_UNDO_MS = 10_000;
/** Cards worked on at once. */
export const CLEAR_ALL_CONCURRENCY = 2;
/** The newest manifest entries kept (the archives themselves stay on origin, and in each task's history). */
export const MANIFEST_LIMIT = 2000;

export const KEPT_CHANGED = "It changed while Clear all ran, so it was kept.";
export const KEPT_BUSY = "It was being answered somewhere else, so it was kept.";
export const KEPT_OUTSIDE = "It isn't in Cleanup any more, so it was kept.";
const KEPT_GONE = "It's gone.";

/** One archived repo of a task that Clear all let go, or tried to. */
export interface ArchiveManifestEntry {
  jobId: string;
  taskId: string;
  title: string;
  /** owner/name, as the task records it; never a remote URL. */
  repo: string | null;
  path: string;
  branch: string;
  head: string;
  /** Commits not on its base; null when the base couldn't be read. */
  commits: number | null;
  /** The ref on the repo's origin, read back at `head`; null: nothing unshipped there. */
  ref: string | null;
  remote: "origin";
  /** When the archive was read back from origin. */
  verifiedAt: string;
}

/** The facts a card needs to be let go: its decision, its task, and its "Let it go" option. */
export interface CleanupTarget {
  ask: Ask;
  decision: Decision;
  task: Task;
  option: string;
}

const oneLine = (text: string) => text.replace(/\s+/g, " ").trim().toLowerCase();

/**
 * A card that's in Cleanup now, at this revision, or why it isn't (the
 * card's words, when it's kept). The same
 * rule the tray folds by (an adopted retention warning: your-move.ts), and
 * more: open, no due time (a due card leads the tray instead), no scope or
 * hold, its decision open, and its one task an open push task with a
 * sandbox that hasn't shipped since its last turn.
 */
export function cleanupTarget(engine: TeamEngine, service: Pick<BoatService, "store" | "shippedSinceLastTurn">, askId: string, revision: number): CleanupTarget | string {
  let ask: Ask;
  try {
    ask = engine.store.get("ask", askId);
  } catch {
    return KEPT_GONE;
  }
  if (ask.state !== "open" || ask.revision !== revision) return KEPT_CHANGED;
  if (ask.due) return "It has a due time now, so it was kept.";
  if (ask.scope || ask.after.heldUntil || !ask.legacyDecisionId) return KEPT_OUTSIDE;
  const decision = service.store.decision(ask.legacyDecisionId);
  if (!decision || decision.status !== "open" || !isRetentionWarning(decision) || decision.taskIds.length !== 1) return KEPT_OUTSIDE;
  const task = service.store.get(decision.taskIds[0]!);
  if (!task || task.role === "review" || task.delivery !== "push" || task.sandboxId === null) return KEPT_OUTSIDE;
  if (task.status === "done" || task.status === "cancelled") return "Its task is closed already.";
  if (task.status !== "idle" && task.status !== "failed") return "Its task is running, so it was kept.";
  if (service.shippedSinceLastTurn(task)) return "Its work shipped already.";
  const index = decision.options.findIndex((option) => oneLine(option) === "let it go");
  const option = index >= 0 ? ask.options.find((o) => o.id === String(index)) : undefined;
  if (!option) return "It has no Let it go, so it was kept.";
  return { ask, decision, task, option: option.id };
}

interface Item {
  askId: string;
  revision: number;
  decisionId: string;
  taskId: string;
  option: string;
  consent: OwnerConsent;
}
interface Job {
  id: string;
  items: Item[];
  undoUntil: number;
  cancelled: boolean;
  /** Cards not let go yet: Undo keeps these. */
  waiting: Set<string>;
  wake: () => void;
  woken: Promise<void>;
}

export interface CleanupOptions {
  /** The Undo window (tests shorten it). */
  undoMs?: number;
  concurrency?: number;
  /** The plugin log. */
  log?: (text: string) => void;
  /** Archive a task's work (default: BoatService.archiveWork). */
  archive?: (taskId: string) => Promise<ArchiveOutcome>;
}

/** Run at most `n` at a time, first come first served; a finished one hands its slot straight to the next. */
function limiter(n: number) {
  let active = 0;
  const queue: (() => void)[] = [];
  return async <T>(fn: () => Promise<T>): Promise<T> => {
    if (active < n) active++;
    else await new Promise<void>((resolve) => queue.push(resolve));
    try {
      return await fn();
    } finally {
      const next = queue.shift();
      if (next) next();
      else active--;
    }
  };
}

export function createCleanup(service: BoatService, engine: TeamEngine, options: CleanupOptions = {}) {
  const undoMs = options.undoMs ?? CLEAR_ALL_UNDO_MS;
  const concurrency = Math.max(1, options.concurrency ?? CLEAR_ALL_CONCURRENCY);
  const log = options.log ?? (() => undefined);
  const archive = options.archive ?? ((taskId: string) => service.archiveWork(taskId));
  const jobs = new Map<string, Job>();
  /** Cards a job is working on, by ask id: no second job takes them. */
  const busy = new Map<string, string>();
  const running = new Set<Promise<void>>();

  const liveAsks = () => new Set(engine.store.list("ask").filter((a) => ["open", "confirming", "verifying"].includes(a.state)).map((a) => a.id));
  const kept = () => engine.store.setting<Record<string, { reason: string; at: string }>>("cleanupKept", {});
  function note(askId: string, reason: string | null) {
    const next = { ...kept() };
    if (reason === null) delete next[askId];
    else next[askId] = { reason: reason.slice(0, 400), at: engine.at() };
    // Only cards that can still show: the rest go.
    const live = liveAsks();
    for (const id of Object.keys(next)) if (!live.has(id)) delete next[id];
    engine.store.saveSetting("cleanupKept", next);
    engine.changed();
  }
  function keep(item: Item, reason: string) {
    note(item.askId, reason);
    log(`Clear all kept ${item.taskId}: ${reason}`);
  }

  /** Save what was archived: the manifest, the task's history and the plugin log. Only verified archives get here. */
  function record(job: Job, task: Task, repos: readonly ArchivedRepo[]) {
    const at = engine.at();
    const entries: ArchiveManifestEntry[] = repos.map((repo) => ({
      jobId: job.id, taskId: task.id, title: task.title.slice(0, 200), repo: repo.repo, path: repo.path, branch: repo.branch,
      head: repo.head, commits: repo.commits, ref: repo.ref, remote: "origin", verifiedAt: at,
    }));
    const manifest = engine.store.setting<ArchiveManifestEntry[]>("archiveManifest", []);
    engine.store.saveSetting("archiveManifest", [...manifest, ...entries].slice(-MANIFEST_LIMIT));
    const lines = repos.map(archiveLine).join("; ");
    service.store.addEvent(task.id, "archived", `Archived before Clear all: ${lines}. Verified on origin.`);
    log(`Clear all archived ${task.id}: ${lines}`);
  }

  /** The archive step, then the let-go step, each `concurrency` at a time; the Undo window never holds a slot. */
  const archiving = limiter(concurrency);
  const lettingGo = limiter(concurrency);

  async function one(job: Job, item: Item) {
    let release: (() => void) | null = null;
    try {
      // 1. Hold its decision and archive its work.
      const archived = await archiving(async (): Promise<ArchiveOutcome | null> => {
        if (job.cancelled) return null;
        release = holdDecision(item.decisionId);
        if (release === null) {
          keep(item, KEPT_BUSY);
          return null;
        }
        return archive(item.taskId).catch((error: unknown): ArchiveOutcome => {
          log(`Clear all couldn't archive ${item.taskId}: ${error instanceof Error ? error.message : String(error)}`);
          return { ok: false, reason: "Its work couldn't be archived, so it was kept." };
        });
      });
      if (archived === null) return;
      const task = service.store.get(item.taskId);
      if (archived.ok && task) record(job, task, archived.repos);
      if (!archived.ok) return keep(item, archived.reason);
      // 2. Nothing is let go before the Undo window ends.
      const wait = job.undoUntil - Date.now();
      if (wait > 0 && !job.cancelled) await Promise.race([new Promise((resolve) => setTimeout(resolve, wait)), job.woken]);
      // 3. Let it go, if it's still the card the owner confirmed.
      await lettingGo(() => letGo(job, item, archived.repos));
    } finally {
      job.waiting.delete(item.askId);
      busy.delete(item.askId);
      (release as (() => void) | null)?.();
      engine.changed();
    }
  }

  async function letGo(job: Job, item: Item, repos: readonly ArchivedRepo[]) {
    if (job.cancelled) return;
    const target = cleanupTarget(engine, service, item.askId, item.revision);
    if (typeof target === "string") return keep(item, target);
    // From here it's let go: Undo can't stop it any more.
    job.waiting.delete(item.askId);
    let answered: Ask;
    try {
      answered = engine.answerCleared(item.askId, item.revision, item.option, item.consent);
    } catch {
      return keep(item, KEPT_CHANGED);
    }
    try {
      await service.closeTask(item.taskId, { status: "cancelled", discard: true });
    } catch (error) {
      engine.reopenCleared(item.askId, answered.revision);
      return keep(item, `Couldn't let it go: ${error instanceof Error ? error.message : String(error)}`.slice(0, 400));
    }
    const optionText = target.decision.options[Number(item.option)] ?? "Let it go";
    service.store.resolveDecision(item.decisionId, "answered", optionText, true, item.consent);
    const where = repos.filter((repo) => repo.ref !== null);
    const archivedText = where.length ? `Its work is archived: ${where.map(archiveLine).join("; ")}.` : "It had nothing unshipped to archive.";
    service.store.addEvent(item.taskId, "cleared", `Let go with Clear all, the owner's tap in bb (${item.consent.via} ${item.consent.id}). ${archivedText}`);
    engine.store.event(item.askId, "cleared", "owner", engine.at(), {
      jobId: job.id, taskId: item.taskId, consent: item.consent.id,
      archives: repos.map((repo) => ({ repo: repo.repo, path: repo.path, branch: repo.branch, head: repo.head, ref: repo.ref })),
    });
    note(item.askId, null);
    log(`Clear all let go of ${item.taskId}. ${archivedText}`);
  }

  async function run(job: Job) {
    // Every card at once, in order; the limiters keep it to `concurrency` per step.
    await Promise.all(
      job.items.map((item) =>
        one(job, item).catch((error: unknown) => {
          log(`Clear all stopped on ${item.taskId}: ${error instanceof Error ? error.message : String(error)}`);
        }),
      ),
    );
    for (const item of job.items) busy.delete(item.askId);
    jobs.delete(job.id);
    engine.changed();
  }

  return {
    /**
     * Start Clear all for these cards, as the confirm counted them. `owner`
     * is the confirmClearAll handler's tap: it makes the consent for each
     * card, checked here before anything runs. Cards not in Cleanup now
     * are skipped and left as they are.
     */
    start(items: readonly { askId: string; revision: number }[], owner: OwnerTap): { jobId: string; count: number; skipped: number; undoUntil: string } {
      engine.requireEnabled();
      const seen = new Set<string>();
      const targets: CleanupTarget[] = [];
      for (const { askId, revision } of items) {
        if (seen.has(askId)) continue;
        seen.add(askId);
        if (busy.has(askId)) continue;
        const target = cleanupTarget(engine, service, askId, revision);
        if (typeof target !== "string") targets.push(target);
      }
      // The owner's consent for each card, before anything runs: a tap that
      // isn't the owner's (another plugin) refuses the whole Clear all.
      const ready: Item[] = targets.map((target) => {
        const subject = { kind: "ask" as const, askId: target.ask.id, revision: target.ask.revision, option: target.option };
        const consent = owner.consent(subject);
        assertOwnerConsent(consent, subject);
        return { askId: target.ask.id, revision: target.ask.revision, decisionId: target.decision.id, taskId: target.task.id, option: target.option, consent };
      });
      const undoUntil = Date.now() + undoMs;
      let wake = () => {};
      const woken = new Promise<void>((resolve) => (wake = resolve));
      const job: Job = { id: `ca_${randomUUID().replaceAll("-", "").slice(0, 12)}`, items: ready, undoUntil, cancelled: false, waiting: new Set(ready.map((i) => i.askId)), wake, woken };
      if (ready.length) {
        for (const item of ready) {
          busy.set(item.askId, job.id);
          // A fresh try: an earlier note goes.
          if (kept()[item.askId]) note(item.askId, null);
        }
        jobs.set(job.id, job);
        log(`Clear all started for ${ready.length} card${ready.length === 1 ? "" : "s"}: ${ready.map((i) => i.taskId).join(", ")}`);
        const done = run(job).finally(() => running.delete(done));
        running.add(done);
        engine.changed();
      }
      return { jobId: job.id, count: ready.length, skipped: seen.size - ready.length, undoUntil: new Date(undoUntil).toISOString() };
    },
    /** Undo: every card not let go yet stays. Archives already made stay too. */
    cancel(jobId: string): { stopped: number } {
      const job = jobs.get(jobId);
      if (!job || job.cancelled) return { stopped: 0 };
      job.cancelled = true;
      job.wake();
      const stopped = job.waiting.size;
      log(`Clear all undone: ${stopped} card${stopped === 1 ? "" : "s"} kept`);
      engine.changed();
      return { stopped };
    },
    /** What TeamState shows: the cards kept and why (open ones only), and the cards being worked on. */
    view(): CleanupState {
      const live = liveAsks();
      return {
        kept: Object.entries(kept())
          .filter(([askId]) => live.has(askId))
          .map(([askId, entry]) => ({ askId, reason: entry.reason, at: entry.at }))
          .slice(-500),
        busy: [...busy.keys()].slice(0, 500),
      };
    },
    /** The manifest of what Clear all archived, oldest first. */
    manifest: () => engine.store.setting<ArchiveManifestEntry[]>("archiveManifest", []),
    /** Wait for every running Clear all (tests). */
    async settled(): Promise<void> {
      while (running.size) await Promise.all([...running]);
    },
  };
}
export type Cleanup = ReturnType<typeof createCleanup>;
