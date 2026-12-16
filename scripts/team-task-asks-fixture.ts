// A disposable, fictional Team for two tray asks that both name their task:
// a ship ask for a task that ships by push (no pull request), and the Review
// ask Harbormaster raises for a pull request task. The ship ask opens its own
// confirm (the commits Harbormaster read), then ships after its held 30 s;
// only the Review ask hands off to the Merge form. No live host, cloud
// account, real ship or merge.
import { TeamEngine } from "../src/team/engine.ts";
import { memoryStore } from "../test/fakes.ts";
import { replayDay } from "../test/fixtures/team-day.ts";
import { tapAnswer, tapConfirm } from "../test/owner-tap.ts";
import { isMergeAsk, isShipScopeAsk, type ShipWork } from "../contract-team.ts";

/** What src/merge-interaction.ts says for a task with no pull request. */
const NO_PR = "This task has no pull request to merge.";

export function taskAsksFixture() {
  let now = new Date("2026-11-26T08:00:00Z");
  const engine = new TeamEngine(memoryStore().team, () => {}, () => now);
  replayDay(engine, (at) => { now = new Date(at); }, "09:00");
  const lead = engine.store.list("member").find((m) => m.name === "Web app lead")!;
  // Labelled as src/team/runtime.ts labels a ship ask (src/team/ask-labels.ts);
  // the lead named the task as taskId too.
  const ship = engine.createAsk({
    memberId: lead.id,
    taskId: "t_header",
    verb: "Approve",
    title: "Ship the sticky header",
    unblocks: "Shipping the sticky header",
    secondary: "Deny",
    due: "2026-11-26T10:00:00Z",
    options: [{ id: "approve", label: "Ship to Web app main", effect: "Push the task's commits to main. It can't be undone.", tier: "confirm", recommended: true }],
    recommendedBecause: "its review approved it and nothing changed since",
    scope: { actionClass: "ship", targets: ["t_header"], members: [lead.id], uses: 1, expiresAt: "2026-11-30T09:00:00Z" },
    confirmLabel: "Ship to Web app main",
  });
  // As src/team/mirror.ts raises it for a pull request task.
  engine.createAsk({
    memberId: lead.id,
    taskId: "t_checkout",
    threadId: lead.homeThreadId,
    verb: "Review",
    title: "Review and merge the checkout fix",
    unblocks: "Shipping the finished work",
    secondary: "Send back",
    due: "2026-11-26T10:30:00Z",
    options: [{ id: "merge", label: "Merge PR #128 into main", effect: "Merge the pull request into main. It can't be undone.", tier: "confirm", recommended: true }],
    recommendedBecause: "its review approved this head",
    confirmLabel: "Merge the pull request",
  });
  const work = (): ShipWork[] => [{
    taskId: "t_header", title: "Make the header sticky", baseBranch: "main", source: "sandbox", readAt: now.toISOString(),
    repos: [{ path: "/workspace/web", head: "3f9c2e1a7b5d4c6e8f0a1b2c3d4e5f6a7b8c9d0e", base: "9d8c7b6a5f4e3d2c1b0a9f8e7d6c5b4a3f2e1d0c", branch: "boat/sticky-header", commits: 2 }],
  }];
  const start = now.getTime();
  const wall = Date.now();
  let offset = 0;
  const tick = () => {
    now = new Date(start + offset + Date.now() - wall);
    // The lead's ship after its hold, as src/team/consent.ts runs it: spend the use, push, record the effect.
    const ask = engine.store.get("ask", ship.id);
    if (ask.after.heldUntil && !ask.after.ranAt && Date.parse(ask.after.heldUntil) <= now.getTime()) {
      const grant = engine.store.list("grant").find((g) => g.askId === ship.id && g.status === "active")!;
      engine.useGrant(grant.id, lead.id, "ship", "t_header");
      engine.effectRan(ship.id, lead.id, "Shipped 2 commits to main (3f9c2e1)");
    }
    return engine.state();
  };
  return {
    state: tick,
    advance(ms: number) { offset += ms; return tick(); },
    mutate(method: string, input: { askId: string; revision: number; option?: string; confirmToken?: string; id?: string; teamAsk?: { id: string; revision: number } }) {
      tick();
      switch (method) {
        // The fictional owner's taps, answered the way src/team/runtime.ts answers them.
        case "answerAsk": {
          const result = tapAnswer(engine, { ...input, option: input.option!, text: "", surface: "tray" });
          return isShipScopeAsk(result.ask) && result.ask.state === "confirming"
            ? { ...result, ask: engine.recordWork(result.ask.id, result.ask.revision, work()) }
            : result;
        }
        case "openAskConfirm": return engine.openConfirm(input.askId, input.revision);
        case "confirmAsk": {
          const confirmed = tapConfirm(engine, input.askId, input.revision, input.confirmToken!);
          // The lead ships under the grant at once: 30 s with Cancel first.
          if (confirmed.id === ship.id) engine.holdEffect(ship.id);
          return engine.store.get("ask", confirmed.id);
        }
        case "cancelHeldSend": return engine.cancelHeldSend(input.askId, input.revision);
        case "cancelAskConfirm": return engine.cancelConfirm(input.askId, input.revision);
        // src/merge.ts: the Merge form opens in the task's chat, only for a pull request's Review ask.
        case "requestMerge": {
          if (input.id !== "t_checkout") throw new Error(NO_PR);
          const ask = input.teamAsk && engine.store.get("ask", input.teamAsk.id);
          if (!ask || !isMergeAsk(ask) || ask.taskId !== input.id) throw new Error("This ask changed; review the merge again.");
          return { pending: true, requestId: "fixture-merge", threadId: "checkout-chat", duplicate: false, teamAskId: ask.id };
        }
        default: throw new Error("Unsupported fixture action");
      }
    },
  };
}
