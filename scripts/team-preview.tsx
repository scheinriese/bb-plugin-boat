import { renderToStaticMarkup } from "react-dom/server";
import { TeamPage, TeamAskTray, TeamAskStrip, TeamAvatar, openYourMoveFolds } from "../web/team";
import { setTeamClock } from "../web/team-asks-logic";
import { memoryStore } from "../test/fakes";
import { TeamEngine } from "../src/team/engine";
import { replayDay } from "../test/fixtures/team-day";
import { CHECK_PROPOSAL, yourMoveScene } from "../test/fixtures/team-your-move";
import { setAutoShipFixture, setTeamFixture } from "../test/fixtures/team-preview-sdk";
import { DeliveryField } from "../web/project-page";
import type { AutoShipEntry, AutoShipState } from "../contract-auto";
import type { ProjectDto } from "../contract";
export { heldFixture } from "./team-held-fixture";
export { shipReadFixture } from "./team-ship-read-fixture";
export { taskAsksFixture } from "./team-task-asks-fixture";
export { cleanupFixture } from "./team-cleanup-fixture";
import { cleanupWarnings } from "./team-cleanup-fixture";
import { RETIRED_REPO_WIDE, RETIRED_SHIPPED } from "../src/team/stale-asks";
import { RETIRED_SANDBOX_DELETED, RETIRED_SUPERSEDED } from "../src/team/relevance";
import { collectYourMove } from "../src/team/your-move";
import type { TeamState } from "../contract-team";
import { nativeAskText, nativeOption, nativeRecommendation } from "../src/team/native-ask";
import { shipLabels } from "../src/team/ask-labels";
import { finishedAsks, type TaskWorkFacts } from "../src/team/finished-asks";
import { ARCHIVE_FAILURES, KEPT_DIRTY } from "../src/archive-work";
/**
 * What Harbormaster's task records say for the fictional tasks the scenes
 * name: the auto-ship check fix shipped at 15:20, after its last turn.
 */
const PREVIEW_TASK_FACTS: Record<string, TaskWorkFacts> = {
  t_autoship: { status: "idle", finishedAt: "2026-11-26T15:00:00Z", shippedAt: "2026-11-26T15:20:00Z", mergedAt: null },
};
import { tapAnswer, tapConfirm } from "../test/owner-tap";
const TRAY_MOMENTS: Record<string, string> = {
  "tray-0900": "09:00",
  "tray-receipt": "11:15",
  "tray-many": "15:45",
  "tray-folded": "14:30",
  // Quiet enough that the older approval is one of the three rows shown.
  "tray-reconfirm": "09:00",
  "tray-ship-confirm": "09:00",
  "tray-ship-held": "09:00",
  "tray-ship-failed": "09:00",
  "tray-calm": "15:45",
  "tray-calm-open": "15:45",
  "tray-long-labels": "09:00",
  "tray-long-labels-folded": "09:00",
  // Quiet, so the Cleanup group sits under two asks.
  "tray-cleanup-kept": "09:00",
  "tray-cleanup-clearing": "09:00",
  "ask-long-labels": "09:00",
  "confirm-long-labels": "09:00",
  "board-long-labels": "09:00",
};
/** How far past the replayed moment a scene is drawn (a hold 12 s in, a receipt 2 s old). */
const SCENE_OFFSETS: Record<string, number> = {
  "tray-receipt": 3000,
  "tray-ship-held": 12_000,
  "tray-ship-failed": 2000,
};
export const TEAM_PREVIEW_SCENES = [
  "ask-nora",
  "merge-flow",
  "today",
  "today-long-options",
  "today-auto-shipped",
  "today-chief-shipped",
  // Housekeeping, an old question and what Team retired (fictional): folded, then open.
  "today-cleanup",
  "today-cleanup-open",
  "delivery-asking",
  "delivery-starting",
  "delivery-on",
  "delivery-paused",
  "board",
  "tray",
  "tray-0900",
  "tray-receipt",
  "tray-many",
  "tray-folded",
  "tray-held",
  "tray-cancelled",
  "tray-sent",
  "tray-send",
  "tray-send-crowded",
  "tray-reconfirm",
  "tray-ship-confirm",
  "tray-ship-held",
  "tray-ship-failed",
  "tray-unreadable-ship",
  "tray-task-asks",
  "tray-calm",
  "tray-calm-open",
  "tray-long-labels",
  "tray-long-labels-folded",
  // Cleanup's Clear all (fictional): to try (confirm, Undo, the card it keeps), then a card it kept, then while it runs.
  "tray-cleanup",
  "tray-cleanup-kept",
  "tray-cleanup-clearing",
  "ask-long-labels",
  "confirm-long-labels",
  "board-long-labels",
  "strip",
  "confirm",
  "confirm-retired",
  "confirm-shipped",
  // A project's proposed checks (fictional), to read in Your move and in the tray, with the id the owner says to Nora.
  "today-checks",
  "tray-checks",
  // Twenty "Ship or let go" warnings (fictional), opened: Cleanup scrolls inside the tray under the pinned due asks.
  "tray-cleanup-long",
];
export function renderScene(scene: string, card = false, fixture?: TeamState) {
  if (scene.startsWith("delivery-")) return renderDelivery(scene);
  // Today: Your move with every lead's waiting work, Harbormaster's included.
  const cleanup = scene === "today-cleanup" || scene === "today-cleanup-open";
  const today = scene === "today" || scene === "today-long-options" || scene === "today-auto-shipped" || scene === "today-chief-shipped" || scene === "today-checks" || cleanup;
  openYourMoveFolds(scene === "today-cleanup-open");
  // The proposed checks' scenes, the tray's included, read the same day with Your move's rows.
  const checks = scene === "today-checks" || scene.startsWith("tray-checks");
  const moves =
    (today || checks) && !fixture
      ? yourMoveScene("14:30", { longOptions: scene === "today-long-options", autoShips: scene === "today-auto-shipped", chiefShips: scene === "today-chief-shipped", checks })
      : null;
  let now = new Date("2026-11-26T08:00:00Z");
  const engine =
    moves?.engine ??
    new TeamEngine(
      memoryStore().team,
      () => {},
      () => now,
    );
  const replay =
    moves?.replay ??
    replayDay(
      engine,
      (at) => {
        now = new Date(at);
      },
      (scene === "ask-nora" ? "09:00" : TRAY_MOMENTS[scene]) ??
        (scene === "confirm" ? "18:00" : scene === "strip" ? "09:00" : "14:30"),
    );
  if (moves) now = new Date(moves.now());
  let retiredAskId = "";
  // The surfaces read the replayed moment (receipts last 10 s after 11:15).
  const moment = fixture ? Date.parse(fixture.now) : now.getTime() + (SCENE_OFFSETS[scene] ?? 0);
  setTeamClock(() => moment);
  const folded = scene === "tray-folded";
  // tray-calm and tray-long-labels-folded keep no stored fold: the tray as it first appears in a chat.
  const storage = {
    getItem: () => (scene === "tray-calm" || scene === "tray-long-labels-folded" ? null : folded ? "1" : "0"),
    setItem: () => {},
  };
  (globalThis as { sessionStorage?: unknown }).sessionStorage = storage;
  (globalThis as { localStorage?: unknown }).localStorage = storage;
  if (scene === "confirm") {
    const a = replay.asks.K11;
    tapAnswer(engine, {
      askId: a.id,
      revision: a.revision,
      option: "primary",
      text: "",
      surface: "confirm-view",
    });
  }
  if (scene === "confirm-retired") {
    // Fictional: an older repo-wide ship ask from before ship asks named
    // tasks. Team retires it with its reason; the confirm view says why.
    const lead = engine.store.list("member").find((m) => m.name === "Web app lead")!;
    const ask = engine.createAsk({
      memberId: lead.id,
      verb: "Approve",
      title: "Let the Web app lead ship reviewed work to main",
      unblocks: "Shipping reviewed work",
      secondary: "Deny",
      options: [{ id: "approve", label: "Grant 10 ships for 7 days", effect: "Grants 10 ship actions to acme/web main until 2 Dec.", tier: "confirm" }],
      scope: { actionClass: "ship", targets: ["acme/web:main"], members: [lead.id], uses: 10, expiresAt: "2026-12-02T14:00:00Z" },
      confirmLabel: "Grant 10 ships",
    });
    retiredAskId = engine.retire(ask.id, ask.revision, RETIRED_REPO_WIDE).id;
  }
  if (scene === "confirm-shipped") {
    // Fictional: a lead's ship ask for a task that then shipped another way
    // (the owner's OK in the chief's chat). Team retires it with its reason.
    const lead = engine.store.list("member").find((m) => m.name === "Web app lead")!;
    const ask = engine.createAsk({
      memberId: lead.id,
      verb: "Approve",
      title: "Ship the sticky header to main",
      unblocks: "Shipping the sticky header",
      secondary: "Deny",
      recommendedBecause: "its review approved it and nothing changed since",
      options: [{ id: "approve", label: "Approve", effect: "Push the sticky header to main. It can't be undone.", tier: "confirm", recommended: true }],
      scope: { actionClass: "ship", targets: ["t_sticky"], members: [lead.id], uses: 1, expiresAt: "2026-11-27T14:00:00Z" },
      confirmLabel: "Ship to main",
    });
    // As team_create_ask writes it: its button says where the work lands.
    const labels = shipLabels(ask, [{ project: "Web app", baseBranch: "main" }]);
    const labelled = labels ? engine.putAsk(engine.store.get("ask", ask.id), labels) : ask;
    retiredAskId = engine.retire(labelled.id, labelled.revision, RETIRED_SHIPPED).id;
  }
  if (scene === "tray-reconfirm") {
    // Fictional: a ship approval confirmed before taps carried a consent
    // record. Its grant has none, so the row offers one step (SPEC §5.11).
    const lead = engine.store.list("member").find((m) => m.name === "Web app lead")!;
    const ask = engine.createAsk({
      memberId: lead.id,
      verb: "Approve",
      title: "Ship the checkout rounding fix to main",
      unblocks: "Shipping the checkout fix",
      secondary: "Deny",
      options: [{ id: "approve", label: "Approve", effect: "Push 3 commits to main. It can't be undone.", tier: "confirm" }],
      scope: { actionClass: "ship", targets: ["t_checkout"], members: [lead.id], uses: 1, expiresAt: "2026-11-30T09:00:00Z" },
      confirmLabel: "Ship to main",
    });
    const chosen = tapAnswer(engine, { askId: ask.id, revision: ask.revision, option: "approve", text: "", surface: "tray" }).ask;
    tapConfirm(engine, chosen.id, chosen.revision, engine.openConfirm(chosen.id, chosen.revision).confirmToken);
    const grant = engine.store.list("grant").find((g) => g.askId === ask.id)!;
    engine.store.put("grant", { ...grant, consent: null }, grant.revision);
    const answered = engine.store.get("ask", ask.id);
    engine.store.put("ask", { ...answered, answer: { ...answered.answer!, provenance: "unverified tap", surface: "tool", consent: null } }, answered.revision);
  }
  if (scene.startsWith("tray-ship-")) {
    // Fictional: a lead's one-task, one-use ship ask. Its confirm shows what
    // the plugin read in the sandbox, never the agent's words (SPEC §5.10).
    const lead = engine.store.list("member").find((m) => m.name === "Web app lead")!;
    const ask = engine.createAsk({
      memberId: lead.id,
      verb: "Approve",
      title: "Ship the checkout rounding fix to main",
      unblocks: "Shipping the checkout fix",
      secondary: "Deny",
      options: [{ id: "approve", label: "Approve", effect: "Push the task's commits to main. It can't be undone.", tier: "confirm" }],
      scope: { actionClass: "ship", targets: ["t_checkout"], members: [lead.id], uses: 1, expiresAt: "2026-11-30T09:00:00Z" },
      confirmLabel: "Ship to main",
    });
    const chosen = tapAnswer(engine, { askId: ask.id, revision: ask.revision, option: "approve", text: "", surface: "tray" }).ask;
    const read = engine.recordWork(chosen.id, chosen.revision, [{
      taskId: "t_checkout",
      title: "Fix the checkout total rounding",
      baseBranch: "main",
      source: "sandbox",
      readAt: now.toISOString(),
      repos: [{ path: "/workspace/web", head: "3f9c2e1a7b5d4c6e8f0a1b2c3d4e5f6a7b8c9d0e", base: "9d8c7b6a5f4e3d2c1b0a9f8e7d6c5b4a3f2e1d0c", branch: "boat/checkout-rounding", commits: 3 }],
    }]);
    if (scene !== "tray-ship-confirm") {
      tapConfirm(engine, read.id, read.revision, engine.openConfirm(read.id, read.revision).confirmToken);
      if (scene === "tray-ship-held") {
        engine.holdEffect(ask.id);
        // A pull request's merge approved from its Review ask, waiting out its own hold.
        const merge = engine.createAsk({
          memberId: lead.id,
          taskId: "t_pricing",
          threadId: lead.homeThreadId,
          verb: "Review",
          title: "Review and merge the pricing table fix",
          unblocks: "Merging it",
          secondary: "Not now",
          options: [{ id: "merge", label: "Merge", effect: "Merge the pull request", tier: "confirm" }],
        });
        tapAnswer(engine, { askId: merge.id, revision: merge.revision, option: "merge", text: "", surface: "tray" });
        engine.holdEffect(merge.id);
      } else {
        const grant = engine.store.list("grant").find((g) => g.askId === ask.id)!;
        engine.useGrant(grant.id, lead.id, "ship", "t_checkout");
        engine.effectFailed(ask.id, lead.id, "its commits conflict with the latest main");
      }
    }
  }
  if (scene.startsWith("tray-calm")) calmScene(engine);
  const cleanupState = scene === "tray-cleanup-kept" || scene === "tray-cleanup-clearing" ? cleanupScene(engine, scene === "tray-cleanup-clearing") : undefined;
  // The same long ship ask in the tray, on its own page (open and confirming), and in the board's detail.
  const longAskId = scene.includes("-long-labels")
    ? longLabelScene(engine, {
        assignmentId: scene === "board-long-labels" ? replay.assignments["1"] : null,
        confirming: scene === "confirm-long-labels",
      })
    : "";
  if (today)
    engine.store.saveSetting("beforeTeam", [
      {
        taskId: "t_before_checkout",
        title: "Improve checkout validation",
        threadId: "before-checkout",
        readyAt: "2026-11-25T16:00:00Z",
      },
      {
        taskId: "t_before_docs",
        title: "Update the getting started guide",
        threadId: "before-docs",
        readyAt: "2026-11-25T15:00:00Z",
      },
      {
        taskId: "t_before_pricing",
        title: "Refresh the pricing comparison",
        threadId: "before-pricing",
        readyAt: "2026-11-25T14:00:00Z",
      },
    ]);
  if (scene === "tray") {
    // Live-use regressions (fictional): a renamed lead keeps its project's
    // box, and a native Harbormaster decision with a long question is adopted
    // through the production mapping. Native decisions carry no due time;
    // this one gets 14:00 only so the row shows "overdue" beside a long title.
    const lead = engine.saveMember(
      engine.store.list("member").find((m) => m.name === "Web app lead")!,
      { name: "Web app project lead" },
    );
    const task =
      "Fix the checkout total rounding and check every pricing layout on staging";
    const question = `"${task}" hasn't shipped, and boat deletes its stopped sandbox in about 4 days. Ship it, or let it go?`;
    engine.createAsk({
      memberId: lead.id,
      threadId: lead.homeThreadId,
      verb: "Decide",
      ...nativeAskText({ question, context: null, shortLabel: null }),
      due: "2026-11-26T14:00:00Z",
      options: ["Ship it", "Let it go"].map((label, i) => ({
        id: String(i),
        ...nativeOption(question, label),
        tier: "confirm",
      })),
      secondary: "Not now",
      confirmLabel: "Apply this project decision",
      legacyDecisionId: "d_preview_stale",
    });
  }
  let items = moves?.items;
  let retiredRows: TeamState["retiredRows"] = [];
  if (cleanup && moves) {
    // Fictional: a Ship or let go warning (housekeeping, no due time), a
    // question nobody answered for nine days, and three things Team retired.
    const lead = moves.member("Web app lead");
    const question = '"Video pipeline cleanup" hasn\'t shipped, and boat deletes its stopped sandbox in about 3 days. Ship it, or let it go?';
    engine.createAsk({
      memberId: lead.id,
      threadId: lead.homeThreadId,
      verb: "Decide",
      ...nativeAskText({ question, context: null, shortLabel: null }),
      options: ["Ship it", "Let it go"].map((label, i) => ({ id: String(i), ...nativeOption(question, label), tier: "confirm" })),
      secondary: "Not now",
      confirmLabel: "Apply this project decision",
      legacyDecisionId: "d_preview_retention",
    });
    const old = engine.createAsk({
      memberId: lead.id,
      threadId: lead.homeThreadId,
      verb: "Decide",
      title: "Rename the staging bucket?",
      unblocks: "Cleaning up the staging setup",
      options: [
        { id: "rename", label: "Rename it", effect: "Rename the staging bucket", tier: "contained", recommended: true },
        { id: "keep", label: "Keep the name", effect: "Keep the staging bucket's name", tier: "contained" },
      ],
      recommendedBecause: "the new name matches production",
      secondary: "Not now",
    });
    engine.store.put("ask", { ...old, createdAt: "2026-11-17T10:00:00.000Z" }, old.revision);
    const gone = engine.createAsk({
      memberId: lead.id,
      threadId: lead.homeThreadId,
      verb: "Decide",
      ...nativeAskText({ question: '"Old prototype" hasn\'t shipped, and boat deletes its stopped sandbox in about 2 days. Ship it, or let it go?', context: null, shortLabel: null }),
      options: [{ id: "0", label: "Ship it", effect: "Ship it", tier: "confirm" }],
      secondary: "Not now",
      legacyDecisionId: "d_preview_gone",
    });
    engine.retire(gone.id, gone.revision, RETIRED_SANDBOX_DELETED);
    const replaced = engine.createAsk({
      memberId: lead.id,
      threadId: lead.homeThreadId,
      verb: "Decide",
      title: "Which pricing headline ships?",
      unblocks: "Shipping the pricing page",
      options: [{ id: "a", label: "Short headline", effect: "Use the short headline", tier: "contained" }],
      secondary: "Not now",
    });
    engine.retire(replaced.id, replaced.revision, RETIRED_SUPERSEDED);
    retiredRows = [
      {
        key: "merge:t_preview_thumbs", taskId: "t_preview_thumbs", title: "Gallery thumbnails",
        reason: "PR #112 was merged, so this no longer needs you.", at: "2026-11-26T13:50:00.000Z",
        since: "2026-11-20T09:00:00.000Z", threadId: "chat-t_preview_thumbs", prUrl: "https://github.com/acme/web/pull/112",
      },
    ];
    items = collectYourMove({ ...moves.sources, asks: engine.store.list("ask") });
  }
  if (scene === "tray-cleanup-long") {
    // Fictional: twenty unshipped prototypes, each with its retention warning, adopted as Team asks.
    const lead = engine.store.list("member").find((m) => m.name === "Web app lead")!;
    for (let i = 1; i <= 20; i++) {
      const question = `"Prototype ${i}" hasn't shipped, and boat deletes its stopped sandbox in about ${1 + (i % 5)} days. Ship it, or let it go?`;
      engine.createAsk({
        memberId: lead.id,
        threadId: lead.homeThreadId,
        verb: "Decide",
        ...nativeAskText({ question, context: null, shortLabel: null }),
        options: ["Ship it", "Let it go"].map((label, n) => ({ id: String(n), ...nativeOption(question, label), tier: "confirm" })),
        secondary: "Not now",
        confirmLabel: "Apply this project decision",
        legacyDecisionId: `d_preview_retention_${i}`,
      });
    }
    items = collectYourMove({ members: engine.store.list("member"), asks: engine.store.list("ask"), assignments: engine.store.list("assignment") });
  }
  // The Web app lead's proposed checks, waiting for the owner's words.
  const checkProposals = checks ? [CHECK_PROPOSAL] : [];
  const state =
    fixture ??
    engine.state(false, items, finishedAsks(engine.store.list("ask"), (id) => PREVIEW_TASK_FACTS[id] ?? null), [], checkProposals, retiredRows, cleanupState);
  if (scene === "merge-flow") return `<div id="merge-demo"></div><script id="merge-fixture" type="application/json">${JSON.stringify(state).replaceAll("<", "\\u003c")}</script><script type="module" src="/merge-preview.js"></script>`;
  setTeamFixture(state);
  const chief = engine.chief()!;
  // The Nora tile counts the same rows Today draws.
  const count = engine.sidebar(items)!.yourMove.count;
  const tray = scene.startsWith("tray");
  const k1Thread = replay.asks.K1?.threadId ?? "";
  const content =
    tray || scene === "strip" ? (
      <div className={card ? "preview-chat-pane preview-with-card" : "preview-chat-pane"}>
        <div className="preview-chat">
          <h1>
            {tray ? "Nora · chief of staff" : "Fix the checkout total rounding · Web app lead"}
          </h1>
          <div className="preview-transcript">
            <div className="preview-message">
              <TeamAvatar
                name="Nora"
                member={tray ? chief : state.members.find((m) => m.name === "Web app lead")}
              />
              <p>
                {tray
                  ? "Fictional example day. Here is what is waiting on you, most urgent first."
                  : "The fix is in and the checkout tests pass. To check it on staging I need the staging API restarted, so I've asked you and I'm holding here until it's answered."}
              </p>
            </div>
          </div>
          <div className="preview-composer">
            <div className="preview-banner-slot" data-slot="composer banner (bare)">
              {tray ? (
                <TeamAskTray state={state} />
              ) : (
                <TeamAskStrip state={state} threadId={k1Thread} />
              )}
            </div>
            <div className="preview-input">
              {tray ? "Ask Nora anything, or @mention a member" : "Ask for a follow-up"}
            </div>
          </div>
        </div>
        {card && (
          <aside className="preview-context-card" aria-label="Thread context card">
            <p className="preview-card-title">Thread context</p>
            <p>Project · Personal</p>
            <p>Environment · Main Mac</p>
            <p className="preview-card-note">No Team section: the asks live above the composer only.</p>
          </aside>
        )}
      </div>
    ) : scene === "board" || scene === "board-long-labels" ? (
      <TeamPage
        state={state}
        section="board"
        initialSelected={replay.assignments["1"]}
      />
    ) : (
      <TeamPage
        state={state}
        section={
          scene === "confirm"
            ? `ask/${replay.asks.K11.id}`
            : scene === "confirm-retired" || scene === "confirm-shipped"
              ? `ask/${retiredAskId}`
              : scene === "ask-long-labels" || scene === "confirm-long-labels"
                ? `ask/${longAskId}`
                : "today"
        }
      />
    );
  return renderToStaticMarkup(
    <div className="preview-shell">
      <aside className="preview-sidebar">
        <div className="preview-nora">
          <TeamAvatar name="Nora" member={chief} />
          <span>
            <b>Nora</b> · chief of staff
            <small>{engine.store.setting("chiefPreview", "")}</small>
          </span>
          <strong>{count}</strong>
        </div>
        <p>＋ New thread</p>
        <p>◉ Plugins</p>
        <p>ϟ Skills</p>
        <p>◷ Automations</p>
        <p className="preview-active">▣ Team</p>
        <hr />
        <p>Team</p>
        {state.members
          .filter((m) => m.kind === "specialist")
          .map((m) => (
            <p key={m.id}>
              <TeamAvatar name={m.name} member={m} />
              {m.name}
            </p>
          ))}
        <hr />
        {state.members
          .filter((m) => m.kind === "project-lead")
          .map((m) => (
            <div key={m.id}>
              <p>
                <TeamAvatar name={m.name} member={m} />
                {m.name}
              </p>
              {state.assignments
                .filter((a) => a.assignee === m.id)
                .map((a) => (
                  <small key={a.id}>{a.title}</small>
                ))}
            </div>
          ))}
        <p className="preview-caption">
          Fictional example-day fixture
          <br />
          Rendered plugin components
        </p>
      </aside>
      <main>{content}</main>
      {scene === "ask-nora" && <script id="team-fixture" type="application/json" dangerouslySetInnerHTML={{ __html: JSON.stringify({ state, moment }).replace(/</g, "\\u003c") }} />}
    </div>,
  );
}

/**
 * A busy afternoon in the chief's chat (fictional): eight things wait, two of
 * them ship asks stored the way older leads wrote them ("Ship", confirmed with
 * "Apply this action", no recommendation), one of those for work that already
 * shipped, and a decision whose options are long sentences. Team then does
 * what it does when it prepares: open ship asks say where the work lands, the
 * adopted decision carries its orchestrator's recommendation, and the chief
 * recommends on the older ship ask (team_recommend).
 */
function calmScene(engine: TeamEngine) {
  const lead = engine.store.list("member").find((m) => m.name === "Web app lead")!;
  const ship = (taskId: string, title: string, due: string) =>
    engine.createAsk({
      memberId: lead.id,
      verb: "Approve",
      title,
      unblocks: "Shipping the finished work",
      secondary: "Deny",
      due,
      options: [{ id: "approve", label: "Ship", effect: "Push the task's commits to main. It can't be undone.", tier: "confirm" }],
      scope: { actionClass: "ship", targets: [taskId], members: [lead.id], uses: 1, expiresAt: "2026-11-30T09:00:00Z" },
    });
  const checkout = ship("t_checkout", "Ship the checkout rounding fix to main", "2026-11-26T16:30:00Z");
  const autoship = ship("t_autoship", "Ship the auto-ship check fix to main", "2026-11-26T15:30:00Z");
  // src/team/runtime.ts relabels open ship asks once (src/team/ask-labels.ts).
  for (const ask of [checkout, autoship]) {
    const labels = shipLabels(ask, [{ project: "Web app", baseBranch: "main" }]);
    if (labels) engine.putAsk(engine.store.get("ask", ask.id), labels);
  }
  const chief = engine.chief()!;
  engine.recommend(checkout.id, chief.id, "approve", "its review approved it and nothing changed since");
  const question = "The build Mac is offline. Where should the Safari check for the pricing page run?";
  const options = [
    "Run it with WebKit in Iris's sandbox and attach screenshots of every breakpoint",
    "Wait for the build Mac to come back online tomorrow morning",
  ];
  // The orchestrator's recommendation, as src/team/mirror.ts adopts it.
  const recommendation = nativeRecommendation({
    options,
    recommendation: `${options[0]}: the release is tomorrow and WebKit catches the same layout bugs`,
  });
  engine.createAsk({
    memberId: lead.id,
    threadId: lead.homeThreadId,
    verb: "Decide",
    ...nativeAskText({ question, context: "The pricing page is waiting on its Safari screenshots.", shortLabel: "Where should the Safari check run?" }),
    due: "2026-11-26T17:00:00Z",
    options: options.map((label, i) => ({
      id: String(i),
      ...nativeOption(question, label),
      tier: "confirm",
      recommended: recommendation?.index === i,
    })),
    recommendedBecause: recommendation?.because ?? "",
    secondary: "Not now",
    confirmLabel: "Apply this project decision",
    legacyDecisionId: "d_preview_safari",
  });
}

/**
 * A ship ask for a project with a long name and a long release branch
 * (fictional), labelled as src/team/runtime.ts labels it: the whole outcome
 * on the button, a bounded copy only where 0.3.0 reads. `assignmentId` puts
 * it in that work's board detail; `confirming` taps it, with the commits the
 * plugin read, so its own page shows the full confirmation.
 */
/**
 * The tray's Cleanup after a Clear all (fictional, scripts/team-cleanup-fixture.ts):
 * the oldest card it kept says why under it; while clearing, every card is busy.
 */
function cleanupScene(engine: TeamEngine, clearing: boolean): TeamState["cleanup"] {
  const ids = cleanupWarnings(engine);
  return clearing
    ? { kept: [], busy: ids }
    : {
        kept: [
          { askId: ids[0], reason: KEPT_DIRTY, at: "2026-11-26T08:55:00Z" },
          { askId: ids[1], reason: ARCHIVE_FAILURES["has-submodule"], at: "2026-11-26T08:55:00Z" },
        ],
        busy: [],
      };
}
function longLabelScene(
  engine: TeamEngine,
  { assignmentId = null, confirming = false }: { assignmentId?: string | null; confirming?: boolean } = {},
) {
  const lead = engine.store.list("member").find((m) => m.name === "Web app lead")!;
  const ask = engine.createAsk({
    assignmentId,
    memberId: lead.id,
    verb: "Approve",
    title: "Ship the checkout relaunch",
    unblocks: "Shipping the relaunch",
    secondary: "Deny",
    due: "2026-11-26T09:20:00Z",
    options: [{ id: "approve", label: "Approve", effect: "Push the task's commits to the release branch. It can't be undone.", tier: "confirm", recommended: true }],
    recommendedBecause: "its review approved it and nothing changed since",
    scope: { actionClass: "ship", targets: ["t_relaunch"], members: [lead.id], uses: 1, expiresAt: "2026-11-30T09:00:00Z" },
  });
  const labels = shipLabels(ask, [{
    project: "Storefront checkout and pricing pages for the spring catalogue relaunch",
    baseBranch: "release/2027-spring-catalogue-checkout-pricing-and-localisation",
  }]);
  const labelled = labels ? engine.putAsk(ask, labels) : ask;
  if (!confirming) return labelled.id;
  const chosen = tapAnswer(engine, { askId: labelled.id, revision: labelled.revision, option: "approve", text: "", surface: "confirm-view" }).ask;
  return engine.recordWork(chosen.id, chosen.revision, [{
    taskId: "t_relaunch",
    title: "Relaunch the checkout for the spring catalogue",
    baseBranch: "release/2027-spring-catalogue-checkout-pricing-and-localisation",
    source: "sandbox",
    readAt: engine.at(),
    repos: [{ path: "/workspace/storefront", head: "3f9c2e1a7b5d4c6e8f0a1b2c3d4e5f6a7b8c9d0e", base: "9d8c7b6a5f4e3d2c1b0a9f8e7d6c5b4a3f2e1d0c", branch: "boat/checkout-relaunch", commits: 4 }],
  }]).id;
}

/**
 * Project settings → <project> → Delivery (fictional project): Ships
 * automatically after independent review, asked for (it goes on only from the
 * owner's words in the orchestrator chat), in its hold, on with recent
 * activity and ships on their way, and paused by Pause all.
 */
function renderDelivery(scene: string) {
  const now = Date.now();
  const at = (seconds: number) => new Date(now + seconds * 1000).toISOString();
  const on = scene !== "delivery-asking";
  const policy = {
    id: "pol_preview", kind: "policy" as const, projectId: "web", mode: "auto" as const,
    source: "chat" as const, ref: "msg_preview", threadId: "home-web", quote: "Turn on auto-ship for this project",
    scope: [{ repo: "acme/web", baseBranch: "main" }],
    at: at(scene === "delivery-starting" ? -9 : -7200), effectiveAt: at(scene === "delivery-starting" ? 21 : -7170),
    pausedAt: scene === "delivery-paused" ? at(-300) : null, landing: "push" as const,
  };
  const entry = (id: string, kind: AutoShipEntry["kind"], seconds: number, title: string | null, extra: Partial<AutoShipEntry> = {}): AutoShipEntry => ({
    id, projectId: "web", kind, at: at(seconds), by: "plugin", taskId: null, title, repo: "acme/web", baseBranch: "main", head: null, base: null,
    landedSha: null, prUrl: null, reviewTaskId: null, checks: null, policyId: "pol_preview", ref: null, detail: null, undoneAt: null, undoRef: null, ...extra,
  });
  const ran = [{ name: "test", state: "pass (exit 0)" }, { name: "typecheck", state: "pass (exit 0)" }, { name: "build", state: "none" }];
  const entries = scene === "delivery-on"
    ? [
        entry("as_4", "failed", -240, "Search filters", { reviewTaskId: "t_rev_search", detail: "Not shipped: the checks the plugin ran failed: test exited 1 (2 failing)." }),
        entry("as_3", "shipped", -720, "Sticky header on mobile", { head: "4f2c9a1".padEnd(40, "0"), reviewTaskId: "t_rev_sticky", checks: ran }),
        entry("as_2", "undone", -3400, "Promo banner copy"),
        entry("as_1", "shipped", -5400, "Promo banner copy", { checks: ran }),
        entry("as_0", "on", -7200, null, { by: "chat", detail: "“Turn on auto-ship for this project”" }),
      ]
    : scene === "delivery-paused"
      ? [entry("as_p", "paused-all", -300, null, { by: "settings", projectId: "*", detail: "1 project paused" }), entry("as_1", "shipped", -5400, "Promo banner copy", { checks: ran })]
      : [];
  const state: AutoShipState = {
    holdSeconds: 30,
    projects: [{
      projectId: "web", name: "Web app", baseBranch: "main", landing: "push", policy: on ? policy : null,
      state: !on ? "off" : scene === "delivery-starting" ? "starting" : scene === "delivery-paused" ? "paused" : "on",
      held: scene === "delivery-on"
        ? [
            { taskId: "t_cart", title: "Cart drawer totals", projectId: "web", phase: "hold", until: at(18) },
            { taskId: "t_nav", title: "Keyboard focus in the nav", projectId: "web", phase: "checks", until: null },
          ]
        : [],
      orchestratorThreadId: "home-web",
    }],
    entries,
  };
  setAutoShipFixture(state);
  const project = {
    id: "web", name: "Web app", repos: [{ repo: "acme/web", baseBranch: "main" }], environment: null, snapshot: null, protocolPath: null,
    workerMode: "chat", delivery: on ? "auto" : "push", autoShip: on ? policy : null, protectedBranches: [], instructions: "", machineType: null,
    reviewer: null, createdAt: at(-86400), updatedAt: at(-60),
  } as unknown as ProjectDto;
  return renderToStaticMarkup(
    <div className="boat-ui preview-delivery">
      <div className="boat-projects">
        <p className="preview-delivery-path">Settings → Plugins → Harbormaster → Projects → Web app → Delivery</p>
        <h1>Web app</h1>
        <DeliveryField project={project} delivery="auto" onChange={() => {}} base="main" />
        <p className="preview-caption">Fictional project · rendered plugin components</p>
      </div>
    </div>,
  );
}
