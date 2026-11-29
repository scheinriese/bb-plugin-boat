// A disposable, fictional Team. No live host, cloud account or real send.
import { TeamEngine } from "../src/team/engine.ts";
import { memoryStore } from "../test/fakes.ts";
import { replayDay } from "../test/fixtures/team-day.ts";

export function heldFixture(phase: string) {
  let now = new Date("2026-11-26T08:00:00Z");
  const engine = new TeamEngine(memoryStore().team, () => {}, () => now);
  const replay = replayDay(engine, (at) => { now = new Date(at); }, "13:10");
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
        case "answerAsk": return engine.answer({ ...input, option: input.option!, text: "", surface: "tray" });
        case "openAskConfirm": return engine.openConfirm(input.askId, input.revision);
        case "confirmAsk": return engine.confirm(input.askId, input.revision, input.confirmToken!);
        case "cancelAskConfirm": return engine.cancelConfirm(input.askId, input.revision);
        default: throw new Error("Unsupported fixture action");
      }
    },
  };
}
