import { renderToStaticMarkup } from "react-dom/server";
import { TeamPage, TeamAskTray, TeamAskStrip, TeamAvatar } from "../web/team";
import { setTeamClock } from "../web/team-asks-logic";
import { memoryStore } from "../test/fakes";
import { TeamEngine } from "../src/team/engine";
import { replayDay } from "../test/fixtures/team-day";
import { yourMoveScene } from "../test/fixtures/team-your-move";
import { setTeamFixture } from "../test/fixtures/team-preview-sdk";
export { heldFixture } from "./team-held-fixture";
import type { TeamState } from "../contract-team";
import { nativeAskText, nativeOption } from "../src/team/native-ask";
const TRAY_MOMENTS: Record<string, string> = {
  "tray-0900": "09:00",
  "tray-receipt": "11:15",
  "tray-many": "15:45",
  "tray-folded": "14:30",
};
export const TEAM_PREVIEW_SCENES = [
  "ask-nora",
  "merge-flow",
  "today",
  "today-long-options",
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
  "strip",
  "confirm",
];
export function renderScene(scene: string, card = false, fixture?: TeamState) {
  // Today: Your move with every lead's waiting work, Harbormaster's included.
  const today = scene === "today" || scene === "today-long-options";
  const moves =
    today && !fixture
      ? yourMoveScene("14:30", { longOptions: scene === "today-long-options" })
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
  // The surfaces read the replayed moment (receipts last 10 s after 11:15).
  const moment = fixture ? Date.parse(fixture.now) : now.getTime() + (scene === "tray-receipt" ? 3000 : 0);
  setTeamClock(() => moment);
  const folded = scene === "tray-folded";
  (globalThis as { sessionStorage?: unknown }).sessionStorage = {
    getItem: () => (folded ? "1" : "0"),
    setItem: () => {},
  };
  if (scene === "confirm") {
    const a = replay.asks.K11;
    engine.answer({
      askId: a.id,
      revision: a.revision,
      option: "primary",
      text: "",
      surface: "confirm-view",
    });
  }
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
  const state = fixture ?? engine.state(false, moves?.items);
  if (scene === "merge-flow") return `<div id="merge-demo"></div><script id="merge-fixture" type="application/json">${JSON.stringify(state).replaceAll("<", "\\u003c")}</script><script type="module" src="/merge-preview.js"></script>`;
  setTeamFixture(state);
  const chief = engine.chief()!;
  // The Nora tile counts the same rows Today draws.
  const count = engine.sidebar(moves?.items)!.yourMove.count;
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
    ) : scene === "board" ? (
      <TeamPage
        state={state}
        section="board"
        initialSelected={replay.assignments["1"]}
      />
    ) : (
      <TeamPage
        state={state}
        section={scene === "confirm" ? `ask/${replay.asks.K11.id}` : "today"}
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
