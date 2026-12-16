// A disposable, fictional Team for the tray's ship confirm when the plugin
// can't read the task's commits at first (a sandbox it couldn't wake), then
// can: the owner taps the ship button, the confirm says why with one Try
// again button, and Try again reads them. No live host, cloud account or
// real ship.
import { TeamEngine } from "../src/team/engine.ts";
import { memoryStore } from "../test/fakes.ts";
import { replayDay } from "../test/fixtures/team-day.ts";
import { tapAnswer, tapConfirm } from "../test/owner-tap.ts";
import type { ShipWork } from "../contract-team.ts";
import { shipReadError } from "../src/team/consent.ts";

const TITLE = "Fix the checkout total rounding";
/** The words src/team/consent.ts shipReadError uses when waking the sandbox didn't work. */
const READ_FAILED = shipReadError(TITLE, { stopped: true, woke: false });

export function shipReadFixture() {
  let now = new Date("2026-11-26T08:00:00Z");
  const engine = new TeamEngine(memoryStore().team, () => {}, () => now);
  replayDay(engine, (at) => { now = new Date(at); }, "09:00");
  const lead = engine.store.list("member").find((m) => m.name === "Web app lead")!;
  engine.createAsk({
    memberId: lead.id,
    verb: "Approve",
    title: "Ship the checkout rounding fix to main",
    unblocks: "Shipping the checkout fix",
    secondary: "Deny",
    // Labelled as src/team/runtime.ts labels a ship ask (src/team/ask-labels.ts).
    options: [{ id: "approve", label: "Ship to Web app main", effect: "Push the task's commits to main. It can't be undone.", tier: "confirm", recommended: true }],
    recommendedBecause: "its review approved it and nothing changed since",
    scope: { actionClass: "ship", targets: ["t_checkout"], members: [lead.id], uses: 1, expiresAt: "2026-11-30T09:00:00Z" },
    confirmLabel: "Ship to Web app main",
  });
  const work = (): ShipWork[] => [{
    taskId: "t_checkout", title: TITLE, baseBranch: "main", source: "sandbox", readAt: now.toISOString(),
    repos: [{ path: "/workspace/web", head: "3f9c2e1a7b5d4c6e8f0a1b2c3d4e5f6a7b8c9d0e", base: "9d8c7b6a5f4e3d2c1b0a9f8e7d6c5b4a3f2e1d0c", branch: "boat/checkout-rounding", commits: 3 }],
  }];
  // The first read of each confirm fails; Try again finds the sandbox resumed.
  let failNextRead = true;
  const start = now.getTime();
  const wall = Date.now();
  let offset = 0;
  const tick = () => {
    now = new Date(start + offset + Date.now() - wall);
    return engine.state();
  };
  return {
    state: tick,
    advance(ms: number) { offset += ms; return tick(); },
    mutate(method: string, input: { askId: string; revision: number; option?: string; confirmToken?: string }) {
      tick();
      switch (method) {
        // The fictional owner's taps, answered the way src/team/runtime.ts answers them.
        case "answerAsk": {
          const result = tapAnswer(engine, { ...input, option: input.option!, text: "", surface: "tray" });
          if (result.ask.state !== "confirming") return result;
          failNextRead = true;
          return { ...result, message: READ_FAILED };
        }
        case "openAskConfirm": {
          const current = engine.store.get("ask", input.askId);
          if (current.revision !== input.revision || current.state !== "confirming") throw new Error("This ask changed; check it again");
          if (!current.work && failNextRead) {
            failNextRead = false;
            throw new Error(READ_FAILED);
          }
          const shown = current.work ? current : engine.recordWork(current.id, current.revision, work());
          return engine.openConfirm(shown.id, shown.revision);
        }
        case "confirmAsk": return tapConfirm(engine, input.askId, input.revision, input.confirmToken!);
        case "cancelAskConfirm": return engine.cancelConfirm(input.askId, input.revision);
        default: throw new Error("Unsupported fixture action");
      }
    },
  };
}
