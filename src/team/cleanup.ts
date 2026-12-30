// Clear all in the tray's Cleanup group (docs/team/SPEC.md §5.14): one tap
// by the owner, after one confirm, lets go of every "Ship or let go" card in
// it, and archives each task's work first.
//
// Owner-only, with the same check as a card's own Let it go: a job starts
// only from the confirmClearAll UI handler, which mints the owner's consent
// for each card (src/owner-consent.ts), and start checks every one before
// anything runs. No agent tool, plugin CLI command or other plugin can start
// one. (bb can't tell its app from its CLI or an agent's shell calling the
// same handler; SECURITY.md. What bounds that is the archive: nothing is let
// go until its work is archived and checked.) Only cards in Cleanup right now count: an
// open "Ship or let go" warning that Team adopted, with no due time, no scope
// and no hold, for one open push task. Anything else the input names stays
// exactly as it was.
//
// Each card like this (two archives at a time, then two let-gos at a time):
// 1. hold its decision (one answer at a time, as answerDecision does), so
//    the mirror and the relevance re-check wait;
// 2. archive its work (BoatService.archiveWork: a private git bundle of
//    every local ref, HEAD and stash entry, on this machine, checked there),
//    recorded in the manifest, the task's history and the plugin log;
// 3. wait out the Undo window: nothing is let go before it ends;
// 4. check that the card is still the one the owner confirmed, and read the
//    task's checkouts again (BoatService.stillArchived): the same sandbox,
//    clean, with the refs, HEAD and stash entries archived. Anything new is
//    archived once more, or the card is kept;
// 5. answer it with their consent (Confirmed in bb), close its task with
//    discard as the overview's Close does, mark its answer as run, and
//    answer its decision.
// A card whose archive fails, whose tree is dirty, or that changed meanwhile
// stays, and the card says why in fixed words (no git output, URL or path).
// A task with a git submodule in any of its checkouts (or one Harbormaster
// can't check for them) is skipped: "It has a submodule, so it was skipped.
// Let it go by hand." A submodule's commits live in a repo of its own, which
// no archive here holds; the read in step 4 checks again. The log says
// "skipped" with the code, and the job's last line counts every outcome.
// The whole Cleanup group goes in one job (up to CLEAR_ALL_MAX cards), with
// one confirm, one Undo window, one start line and one last line; more than
// CLEAR_ALL_BATCH cards are worked through a batch at a time. Every card
// still goes only after its own archive, so a failure in one batch keeps
// only that card.
// Undo stops every card not let go yet, in every batch. Archives already
// made stay, which is harmless.
import { randomUUID } from "node:crypto";
import { CLEAR_ALL_MAX, type Ask, type CleanupState } from "../../contract-team.ts";
import type { OwnerConsent } from "../../contract-consent.ts";
import { assertOwnerConsent, type OwnerTap } from "../owner-consent.ts";
import { holdDecision } from "../decision-answers.ts";
import { ARCHIVE_FAILURES, ARCHIVE_SKIPS, archiveFailed, archiveLine, shownArchive, type ArchiveFailure, type ArchivedRef, type ArchivedRepo } from "../archive-work.ts";
import { isRetentionWarning } from "./native-ask.ts";
import type { ArchivedWork, ArchiveSandbox, BoatService } from "../service.ts";
import type { Decision, Task } from "../store.ts";
import type { TeamEngine } from "./engine.ts";

/** The Undo window: nothing is let go before it ends. */
export const CLEAR_ALL_UNDO_MS = 10_000;
/** Cards worked on at once. */
export const CLEAR_ALL_CONCURRENCY = 2;
/**
 * Cards per batch: a Clear all of more works through them a batch at a
 * time (archive, the Undo window, let go), under the one confirm, job and
 * Undo window. Each card still goes only after its own archive.
 */
export const CLEAR_ALL_BATCH = 200;
/** Task ids the start line names; more are counted. */
const LOGGED_IDS = 200;
/** The newest manifest entries kept (the bundles themselves stay in the plugin's data folder). */
export const MANIFEST_LIMIT = 2000;
/** Refs listed per manifest entry (a repo with more lists the first ones; the bundle has them all). */
const MANIFEST_REFS = 500;

export const KEPT_CHANGED = "It changed while Clear all ran, so it was kept.";
export const KEPT_BUSY = "It was being answered somewhere else, so it was kept.";
export const KEPT_OUTSIDE = "It isn't in Cleanup any more, so it was kept.";
export const KEPT_CLOSE_FAILED = "Its task couldn't be closed, so it was kept.";
const KEPT_GONE = "It's gone.";
const isSkip = (code: string) => ARCHIVE_SKIPS.has(code as ArchiveFailure);

/**
 * The job's one line at the end: how many were let go, kept and skipped
 * (with each code), and how many Undo stopped. "Clear all finished for 5
 * cards: 2 let go, 1 kept (uncommitted-changes 1), 2 skipped (has-submodule 2)".
 */
export function clearAllSummary(outcomes: readonly (string | undefined)[]): string {
  const letGo = outcomes.filter((o) => o === "let-go").length;
  const undone = outcomes.filter((o) => o === undefined).length;
  const codes = (skip: boolean) => {
    const counts = new Map<string, number>();
    for (const o of outcomes) if (o !== undefined && o !== "let-go" && isSkip(o) === skip) counts.set(o, (counts.get(o) ?? 0) + 1);
    const n = [...counts.values()].reduce((a, b) => a + b, 0);
    return `${n} ${skip ? "skipped" : "kept"}${n ? ` (${[...counts].sort(([a], [b]) => a.localeCompare(b)).map(([code, count]) => `${code} ${count}`).join(", ")})` : ""}`;
  };
  const cards = `${outcomes.length} card${outcomes.length === 1 ? "" : "s"}`;
  return `Clear all finished for ${cards}: ${letGo} let go, ${codes(false)}, ${codes(true)}${undone ? `, ${undone} stopped by Undo` : ""}`;
}

/**
 * One archived repo of a task that Clear all let go, or tried to. Its names
 * from git (branch, refs) are as shown (safeGitName: no email, link or
 * token, capped); the exact ones are in `restore`.
 */
export interface ArchiveManifestEntry {
  jobId: string;
  taskId: string;
  title: string;
  /** owner/name, as the task records it; never a remote URL. */
  repo: string | null;
  path: string;
  branch: string;
  head: string | null;
  /** The sandbox it was archived from: Clear all lets go only while it's still that one. */
  sandboxId: string;
  /** sha256 of the local refs, HEAD and stash entries as archived (src/archive-work.ts inventoryText). */
  fingerprint: string;
  /** The bundle in the plugin's data folder (path, SHA-256, size); null when origin has every ref already. */
  bundle: { file: string; sha256: string; bytes: number } | null;
  /** Each ref: in the bundle, or a commit on origin's branches as fetched then. */
  refs: ArchivedRef[];
  /** The restore file on this machine (mode 0600, beside the bundle): every ref, HEAD and branch exactly as git named them. */
  restore: string;
  /** When the bundle was checked here (its SHA-256 and its refs). */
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
  /** How it ended: "let-go", or the code it was kept or skipped with (none: Undo stopped it first). */
  outcome?: string;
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
  archive?: (taskId: string) => Promise<ArchivedWork>;
  /** Read it again right before the let-go (default: BoatService.stillArchived). */
  stillArchived?: (taskId: string, archived: { sandbox: ArchiveSandbox; repos: readonly ArchivedRepo[] }) => Promise<"same" | "changed" | ArchiveFailure>;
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
  const stillArchived = options.stillArchived ?? ((taskId: string, archived: { sandbox: ArchiveSandbox; repos: readonly ArchivedRepo[] }) => service.stillArchived(taskId, archived));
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
  /** Keep a card: its note says why (fixed words), and the log says the code (skipped: a task Clear all doesn't take, ARCHIVE_SKIPS). */
  function keep(item: Item, reason: string, code: string) {
    item.outcome = code;
    note(item.askId, reason);
    log(`Clear all ${isSkip(code) ? "skipped" : "kept"} ${item.taskId}: ${code}`);
  }
  const keepFor = (item: Item, code: ArchiveFailure) => keep(item, ARCHIVE_FAILURES[code], code);

  /** Save what was archived: the manifest, the task's history and the plugin log. Only verified archives get here. */
  function record(job: Job, task: Task, archived: { sandbox: ArchiveSandbox; repos: readonly ArchivedRepo[] }, again: boolean) {
    const at = engine.at();
    const entries: ArchiveManifestEntry[] = archived.repos.map((repo) => {
      const shown = shownArchive(repo);
      return {
        jobId: job.id, taskId: task.id, title: task.title.slice(0, 200), repo: shown.repo, path: shown.path, branch: shown.branch, head: repo.head,
        sandboxId: archived.sandbox.id, fingerprint: repo.fingerprint, bundle: repo.bundle, refs: shown.refs.slice(0, MANIFEST_REFS), restore: repo.restore, verifiedAt: at,
      };
    });
    const manifest = engine.store.setting<ArchiveManifestEntry[]>("archiveManifest", []);
    engine.store.saveSetting("archiveManifest", [...manifest, ...entries].slice(-MANIFEST_LIMIT));
    const lines = archived.repos.map(archiveLine).join("; ");
    const bundled = archived.repos.some((repo) => repo.bundle !== null);
    service.store.addEvent(task.id, "archived", `Archived ${again ? "again, as it changed, " : ""}before Clear all: ${lines}.${bundled ? " Each bundle checked on this machine (its SHA-256 and its refs)." : ""}`);
    log(`Clear all archived ${task.id}${again ? " again" : ""}: ${lines}`);
  }

  /** Archive one task's work: never throws (a failure is a code). */
  const archiveOf = (item: Item): Promise<ArchivedWork> =>
    archive(item.taskId).catch((): ArchivedWork => archiveFailed("work-unreadable"));

  /** The archive step, then the let-go step, each `concurrency` at a time; the Undo window never holds a slot. */
  const archiving = limiter(concurrency);
  const lettingGo = limiter(concurrency);

  async function one(job: Job, item: Item) {
    let release: (() => void) | null = null;
    try {
      // 1. Hold its decision and archive its work.
      const archived = await archiving(async (): Promise<ArchivedWork | null> => {
        if (job.cancelled) return null;
        release = holdDecision(item.decisionId);
        if (release === null) {
          keep(item, KEPT_BUSY, "busy");
          return null;
        }
        return archiveOf(item);
      });
      if (archived === null) return;
      if (!archived.ok) return keepFor(item, archived.code);
      const task = service.store.get(item.taskId);
      if (task) record(job, task, archived, false);
      // 2. Nothing is let go before the Undo window ends.
      const wait = job.undoUntil - Date.now();
      if (wait > 0 && !job.cancelled) await Promise.race([new Promise((resolve) => setTimeout(resolve, wait)), job.woken]);
      // 3. Let it go, if it's still the card the owner confirmed and the work archived.
      await lettingGo(() => letGo(job, item, archived));
    } finally {
      job.waiting.delete(item.askId);
      busy.delete(item.askId);
      (release as (() => void) | null)?.();
      engine.changed();
    }
  }

  /**
   * Right before the let-go: the task's checkouts read again. Still as
   * archived: that archive. Changed (a commit, a ref, a stash since): one
   * more archive, read again too. Anything else: why it's kept.
   */
  async function current(job: Job, item: Item, archived: { sandbox: ArchiveSandbox; repos: readonly ArchivedRepo[] }): Promise<{ sandbox: ArchiveSandbox; repos: readonly ArchivedRepo[] } | ArchiveFailure> {
    const now = await stillArchived(item.taskId, archived).catch((): ArchiveFailure => "work-unreadable");
    if (now === "same") return archived;
    if (now !== "changed") return now;
    if (job.cancelled) return "work-changed";
    const again = await archiveOf(item);
    if (!again.ok) return again.code;
    const task = service.store.get(item.taskId);
    if (task) record(job, task, again, true);
    const after = await stillArchived(item.taskId, again).catch((): ArchiveFailure => "work-unreadable");
    return after === "same" ? again : after === "changed" ? "work-changed" : after;
  }

  async function letGo(job: Job, item: Item, first: { sandbox: ArchiveSandbox; repos: readonly ArchivedRepo[] }) {
    if (job.cancelled) return;
    const before = cleanupTarget(engine, service, item.askId, item.revision);
    if (typeof before === "string") return keep(item, before, "card-changed");
    const archived = await current(job, item, first);
    if (typeof archived === "string") return keepFor(item, archived);
    // Undo may have come while the work was read again; and the card may have moved on.
    if (job.cancelled) return;
    const target = cleanupTarget(engine, service, item.askId, item.revision);
    if (typeof target === "string") return keep(item, target, "card-changed");
    // From here it's let go: Undo can't stop it any more.
    job.waiting.delete(item.askId);
    let answered: Ask;
    try {
      answered = engine.answerCleared(item.askId, item.revision, item.option, item.consent);
    } catch {
      return keep(item, KEPT_CHANGED, "card-changed");
    }
    try {
      await service.closeTask(item.taskId, { status: "cancelled", discard: true });
    } catch {
      engine.reopenCleared(item.askId, answered.revision);
      return keep(item, KEPT_CLOSE_FAILED, "close-failed");
    }
    // It ran: closeTask returned. The receipt says so.
    engine.clearedRan(item.askId, item.consent.id);
    const optionText = target.decision.options[Number(item.option)] ?? "Let it go";
    service.store.resolveDecision(item.decisionId, "answered", optionText, true, item.consent);
    const bundled = archived.repos.filter((repo) => repo.bundle !== null);
    const archivedText = bundled.length ? `Its work is archived: ${bundled.map(archiveLine).join("; ")}.` : "Origin has all of its work.";
    service.store.addEvent(item.taskId, "cleared", `Let go with Clear all, the owner's tap in bb (${item.consent.via} ${item.consent.id}). ${archivedText}`);
    engine.store.event(item.askId, "cleared", "owner", engine.at(), {
      jobId: job.id, taskId: item.taskId, consent: item.consent.id, sandboxId: archived.sandbox.id,
      archives: archived.repos.map((repo) => {
        const shown = shownArchive(repo);
        return { repo: shown.repo, path: shown.path, branch: shown.branch, head: repo.head, fingerprint: repo.fingerprint, bundle: repo.bundle?.file ?? null, sha256: repo.bundle?.sha256 ?? null, restore: repo.restore };
      }),
    });
    item.outcome = "let-go";
    note(item.askId, null);
    log(`Clear all let go of ${item.taskId}. ${archivedText}`);
  }
  const summary = (job: Job) => clearAllSummary(job.items.map((item) => item.outcome));
  async function run(job: Job) {
    // A batch at a time; in a batch, every card at once, in order, and the
    // limiters keep it to `concurrency` per step. A card that fails, in any
    // batch, is kept on its own: every other card still goes only after its
    // own archive, and Undo stops every card not let go yet, in every batch.
    for (let at = 0; at < job.items.length; at += CLEAR_ALL_BATCH) {
      await Promise.all(
        job.items.slice(at, at + CLEAR_ALL_BATCH).map((item) =>
          one(job, item).catch(() => {
            item.outcome ??= "unexpected";
            log(`Clear all stopped on ${item.taskId}: unexpected`);
          }),
        ),
      );
    }
    for (const item of job.items) busy.delete(item.askId);
    jobs.delete(job.id);
    log(summary(job));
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
        const batches = Math.ceil(ready.length / CLEAR_ALL_BATCH);
        const named = ready.slice(0, LOGGED_IDS).map((i) => i.taskId).join(", ");
        const more = ready.length > LOGGED_IDS ? ` and ${ready.length - LOGGED_IDS} more` : "";
        log(`Clear all started for ${ready.length} card${ready.length === 1 ? "" : "s"}${batches > 1 ? ` in ${batches} batches` : ""}: ${named}${more}`);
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
          .slice(-CLEAR_ALL_MAX),
        busy: [...busy.keys()].slice(0, CLEAR_ALL_MAX),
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
