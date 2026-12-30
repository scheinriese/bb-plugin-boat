// A disposable, fictional Team for Clear all in the tray's Cleanup: four
// "Ship or let go" warnings, adopted as src/team/mirror.ts adopts them. The
// oldest has changes that aren't committed, so Clear all keeps it and says
// why. Archiving is pretend here (no sandbox, git or cloud): the other cards
// are let go once the 10 s Undo window ends, with the owner's consent, as
// src/team/cleanup.ts lets them go after their archives are verified and
// read again, unless Undo stops them first.
import { TeamEngine } from "../src/team/engine.ts";
import { memoryStore } from "../test/fakes.ts";
import { replayDay } from "../test/fixtures/team-day.ts";
import { ownerTap } from "../test/owner-tap.ts";
import { nativeAskText, nativeOption } from "../src/team/native-ask.ts";
import { KEPT_DIRTY } from "../src/archive-work.ts";
import { CLEAR_ALL_UNDO_MS } from "../src/team/cleanup.ts";
import type { TeamState } from "../contract-team.ts";

/** The four warnings, oldest first; the first is the one with uncommitted changes. */
export function cleanupWarnings(engine: TeamEngine): string[] {
  const lead = engine.store.list("member").find((m) => m.name === "Web app lead")!;
  return ["Old prototype", "Video pipeline cleanup", "Docs search spike", "Pricing table experiment"].map((title, i) => {
    const question = `"${title}" hasn't shipped, and boat deletes its stopped sandbox in about ${i + 2} days. Ship it, or let it go?`;
    return engine.createAsk({
      memberId: lead.id,
      threadId: lead.homeThreadId,
      verb: "Decide",
      ...nativeAskText({ question, context: null, shortLabel: null }),
      options: ["Ship it", "Let it go"].map((label, n) => ({ id: String(n), ...nativeOption(question, label), tier: "confirm" as const })),
      secondary: "Not now",
      confirmLabel: "Apply this project decision",
      legacyDecisionId: `d_preview_cleanup_${i}`,
    }).id;
  });
}

export function cleanupFixture() {
  let now = new Date("2026-11-26T08:00:00Z");
  const engine = new TeamEngine(memoryStore().team, () => {}, () => now);
  replayDay(engine, (at) => { now = new Date(at); }, "09:00");
  const [dirty] = cleanupWarnings(engine);
  const start = now.getTime();
  const wall = Date.now();
  let cleanup: TeamState["cleanup"] = { kept: [], busy: [] };
  let job: { until: number; waiting: { askId: string; revision: number }[] } | null = null;
  const tick = () => {
    now = new Date(start + Date.now() - wall);
    if (job && now.getTime() >= job.until) {
      // The window is over: each card still as it was is answered "Let it go" (option 1),
      // and its task closed (here, at once), so its receipt says it ran.
      for (const { askId, revision } of job.waiting) {
        const consent = ownerTap("confirmClearAll").consent({ kind: "ask", askId, revision, option: "1" });
        try {
          engine.answerCleared(askId, revision, "1", consent);
          engine.clearedRan(askId, consent.id);
        } catch { /* changed meanwhile: kept */ }
      }
      job = null;
      cleanup = { ...cleanup, busy: [] };
    }
    return engine.state(false, undefined, [], [], [], [], cleanup);
  };
  return {
    state: tick,
    advance: tick,
    mutate(method: string, input: { items?: { askId: string; revision: number }[]; jobId?: string }) {
      tick();
      switch (method) {
        case "confirmClearAll": {
          if (job) throw new Error("Clear all is already running");
          const items = input.items ?? [];
          const until = now.getTime() + CLEAR_ALL_UNDO_MS;
          // The dirty checkout fails its archive at once and keeps its card, with why.
          cleanup = {
            kept: items.some((i) => i.askId === dirty) ? [{ askId: dirty, reason: KEPT_DIRTY, at: now.toISOString() }] : [],
            busy: items.filter((i) => i.askId !== dirty).map((i) => i.askId),
          };
          job = { until, waiting: items.filter((i) => i.askId !== dirty) };
          return { jobId: "ca_preview", count: items.length, skipped: 0, undoUntil: new Date(until).toISOString() };
        }
        case "undoClearAll": {
          const stopped = job?.waiting.length ?? 0;
          job = null;
          cleanup = { ...cleanup, busy: [] };
          return { stopped };
        }
        default: throw new Error("Unsupported fixture action");
      }
    },
  };
}
