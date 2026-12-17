// Your move (SPEC §5.9, §10.2): one list of everything waiting on the owner,
// from Team asks, Harbormaster decisions, the overview's ready work and
// sign-in blockers, across projects. Fictional cast from EXAMPLE-DAY.md.
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  collectYourMove,
  decisionOptions,
  expiredSignIn,
  refusedAccess,
  type YourMoveDecision,
} from "../src/team/your-move.ts";
import { decisionAnswer, decisionOutcome, decisionRecommended } from "../decision-choice.ts";
import { task, yourMoveScene } from "./fixtures/team-your-move.ts";
import { nativeAskText } from "../src/team/native-ask.ts";
import {
  stripModel,
  trayModel,
  yourMoveAction,
  yourMoveCount,
  yourMoveGroups,
  yourMoveMeta,
} from "../web/team-asks-logic.ts";
import { teamStateSchema, yourMoveItemSchema, type YourMoveItem } from "../contract-team.ts";

const mixed = () => yourMoveScene();
const keys = (items: YourMoveItem[]) => items.map((i) => i.key);
const byKey = (items: YourMoveItem[], key: string) =>
  items.find((i) => i.key === key);

test("Your move gathers Team asks, a decision, ready work and sign-in blockers from two projects", () => {
  const { items, member } = mixed();
  assert.deepEqual(
    [...new Set(items.map((i) => i.kind))].sort(),
    ["ask", "blocker", "decision", "merge", "ship"],
  );
  assert.deepEqual(
    [...new Set(items.map((i) => i.project).filter(Boolean))].sort(),
    ["Docs site", "Web app"],
  );
  // Every open Team ask, any verb, any member.
  assert.deepEqual(
    items.filter((i) => i.kind === "ask").map((i) => `${i.asker}: ${i.title}`),
    [
      "Scout: Enter the new jobs database key",
      "Writer: Review the Docs 2.4 release notes",
      "Docs lead: Rebuild the docs search index tonight?",
      "Web app lead: Review and merge the checkout fix",
    ],
  );
  const ship = byKey(items, "ship:t_before_docs")!;
  assert.equal(ship.asker, "Docs lead");
  assert.equal(ship.project, "Docs site");
  assert.equal(ship.detail, "Ready to ship to main");
  assert.deepEqual(yourMoveAction(ship), {
    kind: "ship",
    taskId: "t_before_docs",
    label: "Ship to Docs site main",
  });
  const merge = byKey(items, "merge:t_before_checkout")!;
  assert.equal(merge.project, "Web app");
  assert.equal(merge.prUrl, "https://github.com/acme/web/pull/126");
  assert.deepEqual(yourMoveAction(merge), {
    kind: "merge",
    taskId: "t_before_checkout",
    label: "Merge PR #126",
  });
  // A decision offers its own options, recommended first, and still opens its chat.
  const decision = byKey(items, "decision:d_web_copy")!;
  assert.equal(decision.asker, "Web app lead");
  assert.equal(decision.open, "thread");
  assert.deepEqual(yourMoveAction(decision), {
    kind: "decide",
    decisionId: "d_web_copy",
    options: ["Short headline", "Name every plan"],
    recommended: "Short headline",
    threadId: member("Web app lead").homeThreadId,
  });
  const expired = byKey(items, "blocker:task:t_docs_links")!;
  assert.equal(expired.title, "Sign-in expired: Check the docs links");
  assert.equal(expired.open, "thread");
  // The error itself never reaches the row.
  assert.ok(!JSON.stringify(expired).includes("OAuth"));
  const setup = byKey(items, "blocker:setup:signed-in")!;
  assert.equal(setup.asker, "Harbormaster");
  assert.equal(setup.memberId, null);
  assert.equal(setup.leadId, member("Nora").id);
  assert.deepEqual(yourMoveAction(setup), { kind: "open-sign-in" });
  // Still working: nothing to do.
  assert.ok(!keys(items).some((k) => k.endsWith("t_pricing")));
  for (const item of items) yourMoveItemSchema.parse(item);
});

test("Your move shows an adopted decision once, as its Team ask, and a task once", () => {
  const { items, sources, engine } = mixed();
  // The Docs lead's decision is a Team ask: no decision row, no row for its task.
  assert.equal(byKey(items, "decision:d_docs_index"), undefined);
  assert.ok(!keys(items).some((k) => k.endsWith("t_docs_search")));
  assert.equal(
    items.filter((i) => i.title === "Rebuild the docs search index tonight?")
      .length,
    1,
  );
  // Answered, the ask leaves and the decision still doesn't come back.
  const adopted = engine.store
    .list("ask")
    .find((a) => a.legacyDecisionId === "d_docs_index")!;
  const answered = collectYourMove({
    ...sources,
    asks: sources.asks.map((a) =>
      a.id === adopted.id ? { ...a, state: "answered" as const } : a,
    ),
  });
  assert.equal(answered.length, items.length - 1);
  assert.ok(!keys(answered).some((k) => k.includes("d_docs_index")));
  // A Team ask about a task (the merge ask for PR #126) replaces its Merge row.
  const mergeAsk = sources.asks.find(
    (a) => a.title === "Review and merge the checkout fix",
  )!;
  const covered = collectYourMove({
    ...sources,
    asks: sources.asks.map((a) =>
      a.id === mergeAsk.id ? { ...a, taskId: "t_before_checkout" } : a,
    ),
  });
  assert.equal(byKey(covered, "merge:t_before_checkout"), undefined);
  assert.ok(byKey(covered, `ask:${mergeAsk.id}`));
  // A source that repeats a task, a review task and ready work without an
  // action add nothing.
  const ship = sources.tasks!.find((t) => t.id === "t_before_docs")!;
  const repeated = collectYourMove({
    ...sources,
    tasks: [
      ...sources.tasks!,
      ship,
      { ...ship, id: "t_review", role: "review" },
      { ...ship, id: "t_no_action", canShip: false, prUrl: null },
    ],
  });
  assert.deepEqual(keys(repeated), keys(collectYourMove(sources)));
});

test("Your move groups by lead, the chief first, newest first in each group", () => {
  const { items, member, engine, now } = mixed();
  const state = engine.state(false, items);
  const groups = yourMoveGroups(state);
  assert.deepEqual(
    groups.map((g) => g.name),
    ["Nora", "Docs lead", "Web app lead"],
  );
  assert.deepEqual(
    groups.map((g) => g.lead?.id),
    [member("Nora").id, member("Docs lead").id, member("Web app lead").id],
  );
  for (const group of groups) {
    const times = group.rows.map((r) => Date.parse(r.at));
    assert.deepEqual(
      times,
      [...times].sort((a, b) => b - a),
      `${group.name} is newest first`,
    );
  }
  assert.deepEqual(
    groups[0].rows.map((r) => r.key),
    [
      "blocker:setup:signed-in",
      keys(items).find((k) => byKey(items, k)!.asker === "Scout"),
      keys(items).find((k) => byKey(items, k)!.asker === "Writer"),
    ],
  );
  // Asker, project and age, one line.
  const ship = byKey(items, "ship:t_before_docs")!;
  assert.equal(yourMoveMeta(ship, now()), "Docs lead · Docs site · 25 min ago");
  // A long decision gets the same concise title an adopted one would, never
  // cut mid-word; its full question is the row's detail (tooltip and label).
  const question = "Pick one ".repeat(100).trim() + "?";
  const long = collectYourMove({
    members: engine.store.list("member"),
    asks: [],
    tasks: [],
    decisions: [
      {
        id: "d_long",
        orchestratorThreadId: null,
        question,
        taskIds: ["t_long"],
        askedByTaskId: "t_long",
        createdAt: "2026-11-26T14:00:00.000Z",
      },
    ],
  });
  assert.equal(long.length, 1);
  assert.equal(
    long[0].title,
    nativeAskText({ question, context: null, shortLabel: null }).title,
  );
  assert.ok(long[0].title.length <= 80);
  assert.ok(long[0].detail!.length <= 600 && long[0].detail!.endsWith("…"));
  assert.ok(long[0].detail!.startsWith("Pick one Pick one"));
  // With its label the decision reads as its label, as when it's adopted.
  const labelled = collectYourMove({
    members: engine.store.list("member"),
    asks: [],
    decisions: [
      {
        id: "d_copy",
        orchestratorThreadId: null,
        question: "Which pricing headline should ship with the new plans?",
        shortLabel: "Pricing headline?",
        taskIds: [],
        createdAt: "2026-11-26T14:00:00.000Z",
      },
    ],
  });
  assert.equal(labelled[0].title, "Pricing headline?");
  assert.equal(
    labelled[0].detail,
    "Which pricing headline should ship with the new plans?",
  );
});

test("the Nora tile, the nav badge and Today count the same rows", () => {
  const { items, engine, now } = mixed();
  const state = engine.state(false, items);
  assert.equal(state.yourMove.length, items.length);
  assert.equal(yourMoveCount(state), items.length);
  const sidebar = engine.sidebar(items)!;
  assert.equal(sidebar.yourMove.count, items.length);
  assert.equal(
    yourMoveGroups(state).reduce((n, g) => n + g.rows.length, 0),
    items.length,
  );
  // Ship and Merge need a restated confirmation, like a confirm-tier ask.
  const confirmAsks = state.asks.filter(
    (a) => a.tier === "confirm" && ["open", "confirming", "verifying"].includes(a.state),
  ).length;
  assert.equal(sidebar.yourMove.confirm, confirmAsks + 2);
  // Off, nothing counts.
  assert.equal(yourMoveCount({ ...state, enabled: false }), 0);
  // Every ask the tray or a chat's strip shows is in Your move.
  const listed = new Set(state.yourMove.map((i) => i.askId));
  for (const ask of trayModel(state, now())!.rows)
    assert.ok(listed.has(ask.id), `tray row ${ask.title} is in Your move`);
  for (const threadId of new Set(state.asks.map((a) => a.threadId)))
    for (const ask of stripModel(state, threadId ?? "", now())?.rows ?? [])
      if (["open", "confirming", "verifying"].includes(ask.state))
        assert.ok(listed.has(ask.id), `strip row ${ask.title} is in Your move`);
  // Without Harbormaster's sources the engine's own list is the asks.
  assert.deepEqual(
    engine.yourMove().map((i) => i.kind),
    state.asks
      .filter((a) => ["open", "confirming", "verifying"].includes(a.state))
      .map(() => "ask"),
  );
});

test("an expired sign-in is read from a provider's own sign-in words, never from other failures", () => {
  for (const error of [
    "OAuth token has expired. Please run /login",
    "Invalid API key · Please run /login",
    'API Error: 401 {"type":"authentication_error"} · Please run /login',
    "Not logged in",
    "Your access token could not be refreshed. Please sign in again.",
    "Not logged in. Run `codex login` first.",
  ])
    assert.equal(expiredSignIn(error), "Sign-in expired", error);
  for (const error of [
    "To get started with GitHub CLI, please run: gh auth login",
    "You are not logged into any GitHub hosts.",
  ])
    assert.equal(expiredSignIn(error), "GitHub sign-in expired", error);
  // A bare 401, unauthorized or authentication failure can be a repository
  // refusing access: never "Sign-in expired", but refused access.
  for (const error of [
    "Error: 401 Unauthorized",
    "HTTP 401",
    "unauthorized: the token can't read acme/web",
    "remote: Invalid username or password.\nfatal: Authentication failed for 'https://github.com/acme/web.git/'",
    "remote: Permission to acme/web.git denied to a bot. The requested URL returned error: 403",
    "gh: Bad credentials (HTTP 401)",
    "git@github.com: Permission denied (publickey).",
  ]) {
    assert.equal(expiredSignIn(error), null, error);
    assert.equal(refusedAccess(error), true, error);
  }
  for (const error of [
    null,
    "",
    "Tests failed",
    "The sandbox ran out of disk",
    "Merge conflict in src/app.ts",
    "Login page test expired after 30 s",
  ]) {
    assert.equal(expiredSignIn(error), null, String(error));
    assert.equal(refusedAccess(error), false, String(error));
  }
});

test("refused access shows as Needs access only when the task stopped on it, without the error", () => {
  const { sources, member } = mixed();
  const docs = member("Docs lead").homeThreadId;
  const items = collectYourMove({
    ...sources,
    tasks: [
      ...sources.tasks!,
      task({
        id: "t_docs_deploy",
        title: "Deploy the docs preview",
        orchestratorThreadId: docs,
        broken: true,
        label: "Broken",
        error: "remote: Permission to acme/docs.git denied to a bot. The requested URL returned error: 403",
      }),
      // A 401 a running task got past waits on nobody.
      task({
        id: "t_docs_fetch",
        title: "Fetch the docs analytics",
        orchestratorThreadId: docs,
        error: "Error: 401 Unauthorized",
      }),
    ],
  });
  const row = byKey(items, "blocker:task:t_docs_deploy")!;
  assert.equal(row.title, "Needs access: Deploy the docs preview");
  assert.equal(row.detail, "It stopped when access was refused. Open its chat to see what it needs.");
  assert.equal(row.asker, "Docs lead");
  assert.ok(!JSON.stringify(row).includes("acme/docs.git"));
  assert.equal(byKey(items, "blocker:task:t_docs_fetch"), undefined);
  assert.ok(!items.some((i) => i.title.startsWith("Sign-in expired: Deploy")));
});

test("A decision row offers the overview card's options and recommendation, or Open without options", () => {
  const decision = (over: Partial<YourMoveDecision>): YourMoveDecision => ({
    id: "d_copy",
    orchestratorThreadId: "home-web",
    question: "Which headline?",
    taskIds: [],
    createdAt: "2026-11-26T14:10:00.000Z",
    recommendation: "",
    options: [],
    ...over,
  });
  // The recommendation's prose names an option, or an option is flagged: the
  // same option the overview's card marks, moved first.
  // Its reason is the recommendation's words after the option, if any.
  for (const [d, because] of [
    [decision({ options: ["Long", "Short"], recommendation: "Short: it fits on a phone." }), "it fits on a phone"],
    [decision({ options: ["Long", "Short"], optionDetails: [{ label: "Long" }, { label: "Short", recommended: true }], recommendation: "Keep it brief" }), ""],
  ] as const) {
    assert.deepEqual(decisionOptions(d), { options: ["Short", "Long"], recommended: "Short", recommendedBecause: because });
    assert.equal(decisionOptions(d).recommended, decisionRecommended({ ...d, options: d.options!, recommendation: d.recommendation! }));
  }
  // No option named: the order stays and nothing is starred.
  assert.deepEqual(
    decisionOptions(decision({ options: ["Long", "Short"], recommendation: "Either works" })),
    { options: ["Long", "Short"], recommended: null, recommendedBecause: "" },
  );
  // No options of its own (only a prose recommendation), too many or too long:
  // no cut-down choice, the row opens its chat.
  for (const d of [
    decision({ recommendation: "Ship the short one" }),
    decision({ options: Array.from({ length: 9 }, (_, i) => `Option ${i}`) }),
    decision({ options: ["Short", "x".repeat(201)] }),
  ]) {
    assert.deepEqual(decisionOptions(d), { options: [], recommended: null, recommendedBecause: "" });
    const [row] = collectYourMove({ members: [], asks: [], decisions: [d] });
    assert.deepEqual(yourMoveAction(row!), { kind: "open-thread", threadId: "home-web" });
  }
  // A tap sends what the overview's tap sends: the recommended option accepts
  // the recommendation, any other is the answer.
  assert.deepEqual(decisionAnswer("d_copy", "Short", "Short"), { id: "d_copy", accept: true, answer: null });
  assert.deepEqual(decisionAnswer("d_copy", "Long", "Short"), { id: "d_copy", accept: false, answer: "Long" });
  assert.deepEqual(decisionAnswer("d_copy", "Long", null), { id: "d_copy", accept: false, answer: "Long" });
  // What the owner reads afterwards, including a decision that closed while
  // the answer was on its way.
  assert.equal(decisionOutcome("Short", { ok: true, delivered: true }), "You chose Short");
  assert.equal(decisionOutcome("Short", { ok: true, delivered: false }), "Answer saved. The chat is no longer available for delivery.");
  assert.equal(
    decisionOutcome("Short", { ok: false, delivered: true, closed: "withdrawn" }),
    "Your answer reached the chat, but the decision was withdrawn in the meantime.",
  );
  assert.equal(
    decisionOutcome("Short", { ok: false, delivered: false, closed: "answered" }),
    "The decision was answered elsewhere in the meantime. Your answer wasn't sent.",
  );
});

test("a project's proposed checks wait in Your move and the tray, to read, with the id the owner says to the chief", () => {
  const scene = yourMoveScene("14:30", { checks: true });
  const row = byKey(scene.items, "checks:c_5d0c7a")!;
  assert.deepEqual(
    [row.kind, row.title, row.asker, row.project, row.projectId, row.proposalId, row.at],
    ["checks", "Checks proposed for Web app", "Web app lead", "Web app", "web", "c_5d0c7a", "2026-11-26T14:12:00.000Z"],
  );
  assert.equal(row.detail, 'It would run lint, unit, e2e. To apply it, tell Nora "Approve checks c_5d0c7a"');
  assert.equal(row.leadId, scene.member("Web app lead").id);
  // Nothing to tap: it opens the chief's chat, where the owner's words apply it.
  const chief = scene.engine.chief()!;
  assert.deepEqual([row.open, row.threadId], ["thread", chief.homeThreadId]);
  assert.deepEqual(yourMoveAction(row), { kind: "checks", proposalId: "c_5d0c7a" });
  assert.doesNotThrow(() => yourMoveItemSchema.parse(row));
  // Counted like anything else waiting on the owner.
  assert.equal(yourMoveCount(scene.state()), yourMoveCount(yourMoveScene("14:30").state()) + 1);
  // The tray, above the chief's composer, shows it with its commands and id, before the asks, and counts it.
  const state = scene.state();
  assert.deepEqual(state.checkProposals.map((proposal) => [proposal.id, proposal.checks.map((check) => `${check.name}: ${check.command}`)]), [
    ["c_5d0c7a", ["lint: pnpm lint", "unit: pnpm test:unit --run src/checkout", "e2e: pnpm e2e --grep 'checkout drawer'"]],
  ]);
  const tray = trayModel(state, scene.now())!;
  const without = trayModel(yourMoveScene("14:30").state(), scene.now())!;
  assert.deepEqual(tray.proposals.map((proposal) => proposal.id), ["c_5d0c7a"]);
  assert.equal(tray.waiting, without.waiting + 1);
  // With nothing else waiting, the tray still shows it.
  const alone = trayModel({ ...state, asks: [], checkProposals: state.checkProposals }, scene.now());
  assert.ok(alone);
  assert.equal(alone!.waiting, 1);
  // The schema keeps a long command whole (8 checks, 2000 characters each).
  const long = { ...state.checkProposals[0]!, checks: Array.from({ length: 8 }, (_, i) => ({ name: `c${i}`, command: "x".repeat(2000) })) };
  assert.doesNotThrow(() => teamStateSchema.parse({ ...state, checkProposals: [long] }));
});
