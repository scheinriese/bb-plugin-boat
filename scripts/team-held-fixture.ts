// A disposable, fictional Team. No live host, cloud account or real send.
import { TeamEngine } from "../src/team/engine.ts";
import { memoryStore } from "../test/fakes.ts";
import { replayDay } from "../test/fixtures/team-day.ts";
import { tapAnswer, tapConfirm } from "../test/owner-tap.ts";

export function heldFixture(phase: string) {
  let now = new Date("2026-11-26T08:00:00Z");
  const engine = new TeamEngine(memoryStore().team, () => {}, () => now);
  const replay = replayDay(engine, (at) => { now = new Date(at); }, "13:10");
  if (phase === "tray-send-crowded") {
    engine.putAsk(engine.store.get("ask", replay.asks.K3.id), {
      due: "2026-11-27T09:00:00Z",
    });
    engine.createAsk({
      memberId: replay.asks.K3.memberId,
      title: "Review the service budget",
      verb: "Approve",
      unblocks: "Preparing the service budget",
      due: "2026-11-26T15:00:00Z",
      options: [{ id: "approve", label: "Approve", effect: "Use the service budget", tier: "contained" }],
      secondary: "Deny",
    });
  }
  const sendId = replay.asks.K3.id;
  const start = now.getTime();
  const wall = Date.now();
  let offset = phase === "tray-held" ? 12_000 : 0;
  const tick = () => {
    now = new Date(start + offset + Date.now() - wall);
    const ask = engine.store.get("ask", sendId);
    if (ask.after.heldUntil && !ask.after.ranAt && Date.parse(ask.after.heldUntil) <= now.getTime()) {
      const grant = engine.store.list("grant").find((g) => g.askId === sendId && g.status === "active")!;
      engine.useGrant(grant.id, ask.memberId, "external-send", "garage");
      engine.effectRan(sendId, ask.memberId, "Fictional delivery receipt checked");
    }
    return engine.state();
  };
  if (phase === "tray-cancelled") {
    const ask = engine.store.get("ask", sendId);
    engine.cancelHeldSend(sendId, ask.revision);
  }
  if (phase === "tray-sent") { offset = 30_000; tick(); }
  return {
    state: tick,
    advance(ms: number) { offset += ms; return tick(); },
    mutate(method: string, input: { askId: string; revision: number; option?: string; confirmToken?: string }) {
      tick();
      switch (method) {
        case "cancelHeldSend": return engine.cancelHeldSend(input.askId, input.revision);
        // The fictional owner's taps, made the way the tray's UI handlers make them.
        case "answerAsk": return tapAnswer(engine, { ...input, option: input.option!, text: "", surface: "tray" });
        case "openAskConfirm": return engine.openConfirm(input.askId, input.revision);
        case "confirmAsk": return tapConfirm(engine, input.askId, input.revision, input.confirmToken!);
        case "cancelAskConfirm": return engine.cancelConfirm(input.askId, input.revision);
        default: throw new Error("Unsupported fixture action");
      }
    },
  };
}
