// Every ask the owner sees recommends one action, and every button says its
// outcome: team_create_ask needs exactly one recommended option and a reason;
// the chief can recommend on an older ask that has none; adopted decisions
// and pull request reviews carry their own recommendation; a ship ask's
// buttons say where the work lands. And a ship confirm wakes a stopped
// sandbox itself instead of sending the owner to resume it.
import assert from "node:assert/strict";
import { test } from "node:test";
import { createFakePluginHost, makeThreadResponse } from "@get-bb/plugin-sdk/testing";
import { makeService } from "./fakes.ts";
import { strictTeamSpawn } from "./team-spawn.ts";
import { answerHeads, HEAD_A, HEAD_B, headsOutput, insertShipTask } from "./ship-heads.ts";
import { tapAnswer, trayRpc } from "./owner-tap.ts";
import { createTeamRuntime } from "../src/team/runtime.ts";
import { SHIP_ACTION, shipReadError } from "../src/team/consent.ts";
import { shipLabels, shipOutcome } from "../src/team/ask-labels.ts";
import { nativeRecommendation } from "../src/team/native-ask.ts";
import { mergeLabel } from "../src/team/mirror.ts";
import {
  askConfirmLabel,
  askSchema,
  becauseText,
  CONFIRM_LABEL_MAX,
  LABEL_MAX,
  optionLabel,
  type Ask,
  type Member,
  type TeamState,
} from "../contract-team.ts";
import { askWorkDone, confirmButtonLabel, stripModel, trayModel } from "../web/team-asks-logic.ts";
import { finishedAsks, taskWorkDone } from "../src/team/finished-asks.ts";
import { RETIRED_SHIPPED } from "../src/team/stale-asks.ts";
import type { Runtime } from "../src/runtime.ts";

const DAY = 86_400_000;

async function setup(t: { after(fn: () => unknown): void }) {
  const env = makeService();
  const { bb, harness } = createFakePluginHost({ pluginId: "boat" });
  t.after(() => harness.lifecycle.dispose());
  harness.sdk.stub("system.uiPreferences.list", async () => ({ preferences: { "sidebar.threadListProvider": { value: "builtin", revision: 1 } } }));
  harness.sdk.stub("threads.spawn", strictTeamSpawn(async () => ({ thread: { id: "home-chief" } })));
  harness.sdk.stub("threads.send", async () => ({ delivery: "sent" }));
  harness.sdk.stub("threads.get", async ({ threadId }) => makeThreadResponse({ id: threadId, projectId: threadId === "home-chief" ? "proj_personal" : "proj_web" }));
  const runtime = {
    bb, service: env.service, changed() {},
    chatApproval: async () => ({ ok: false, reason: "the user hasn't written here" }),
    notify: async () => {},
  } as unknown as Runtime;
  const team = createTeamRuntime(runtime);
  runtime.team = team;
  env.store.addOrchestrator("home-web", { id: "web", name: "Web app" });
  await harness.behavior.callRpc("teamSave", { enabled: true });
  const engine = team.engine;
  const lead = engine.store.list("member").find((m) => m.homeThreadId === "home-web") as Member;
  const chief = engine.chief()!;
  const tool = async (name: string, input: unknown, threadId = "home-web") => {
    const result = (await harness.behavior.callAgentTool(name, input, { threadId })) as { content: { text: string }[]; isError?: boolean };
    return result.content[0].text;
  };
  const rpc = trayRpc(<T>(method: string, input: unknown) => harness.behavior.callRpc(method, input) as Promise<T>, team);
  return { env, team, engine, lead, chief, tool, rpc };
}

const option = (id: string, label: string, recommended?: boolean) => ({
  id, label, effect: label, tier: "contained" as const, ...(recommended === undefined ? {} : { recommended }),
});
const ask = (memberId: string, options: unknown[], extra: Record<string, unknown> = {}) => ({
  memberId, verb: "Decide", title: "Pick a pricing page layout", unblocks: "Building the pricing page", secondary: "Not now",
  options, ...extra,
});

test("team_create_ask needs exactly one recommended option and a reason, and the card keeps the reason", async (t) => {
  const e = await setup(t);
  // recommended is required on every option, and the reason too.
  await assert.rejects(e.tool("team_create_ask", ask(e.lead.id, [option("a", "Use three cards"), option("b", "Use a table")])), /options\.0\.recommended/);
  await assert.rejects(
    e.tool("team_create_ask", ask(e.lead.id, [option("a", "Use three cards", true), option("b", "Use a table", false)])),
    /recommendedBecause/,
    "no recommendedBecause",
  );
  for (const flags of [[false, false], [true, true]])
    assert.match(
      await e.tool("team_create_ask", ask(e.lead.id, [option("a", "Use three cards", flags[0]), option("b", "Use a table", flags[1])], { recommendedBecause: "it reads best on a phone" })),
      /Mark exactly one option recommended: true/,
    );
  assert.equal(e.engine.store.list("ask").filter((a) => a.memberId === e.lead.id).length, 0, "nothing was raised");
  const created = JSON.parse(
    await e.tool("team_create_ask", ask(e.lead.id, [option("a", "Use three cards", true), option("b", "Use a table", false)], { recommendedBecause: "Because The cards read best on a phone." })),
  ) as { ask: Ask };
  assert.deepEqual(created.ask.options.map((o) => o.recommended), [true, false]);
  assert.equal(created.ask.recommendedBecause, "the cards read best on a phone", "the words after because, as the card reads them");
  assert.equal(created.ask.chiefRecommends, null);
});

test("a ship ask's buttons say where the work lands; older open ones are relabelled once", async (t) => {
  const e = await setup(t);
  answerHeads(e.env, () => HEAD_A);
  const task = await insertShipTask(e.env, "t_sticky", "home-web", "Sticky header");
  e.env.store.update(task.id, { boatProject: "web" });
  const created = JSON.parse(
    await e.tool("team_create_ask", {
      memberId: e.lead.id, verb: "Approve", title: "Ship the sticky header", unblocks: "Shipping it", secondary: "Deny",
      options: [{ id: "approve", label: "Approve", effect: "Push to main. It can't be undone.", tier: "confirm", recommended: true }],
      recommendedBecause: "its review approved it",
      scope: { actionClass: SHIP_ACTION, targets: ["t_sticky"], members: [e.lead.id], uses: 1, expiresAt: new Date(Date.now() + DAY).toISOString() },
    }),
  ) as { ask: Ask };
  assert.equal(created.ask.options.find((o) => o.id === "approve")?.label, "Ship to Web app main");
  assert.equal(created.ask.confirmLabel, "Ship to Web app main", "never Apply this action");
  assert.equal(created.ask.options.find((o) => o.id === "secondary")?.label, "Deny", "the other options keep their words");

  // Asks raised before: "Ship", confirmed with "Apply this action". An open
  // one is relabelled when Team prepares; one mid-confirm is left alone.
  const older = (title: string) =>
    e.engine.createAsk({
      memberId: e.lead.id, verb: "Approve", title, unblocks: "Shipping it", secondary: "Deny",
      options: [{ id: "approve", label: "Ship", effect: "Push to main.", tier: "confirm" }],
      scope: { actionClass: SHIP_ACTION, targets: ["t_sticky"], members: [e.lead.id], uses: 1, expiresAt: new Date(Date.now() + DAY).toISOString() },
    });
  const open = older("Ship the sticky header again");
  const busy = older("Ship the sticky header once more");
  assert.equal(open.confirmLabel, "Apply this action");
  const confirming = tapAnswer(e.engine, { askId: busy.id, revision: busy.revision, option: "approve", text: "", surface: "tray" }).ask;
  await e.team.prepare();
  const relabelled = e.engine.store.get("ask", open.id);
  assert.equal(relabelled.options[0].label, "Ship to Web app main");
  assert.equal(relabelled.confirmLabel, "Ship to Web app main");
  assert.equal(relabelled.revision, open.revision + 1);
  assert.equal(relabelled.state, "open");
  assert.deepEqual(e.engine.store.get("ask", busy.id), confirming, "a confirm in progress is never rewritten");
  // Once is enough: the next prepare changes nothing.
  await e.team.prepare();
  assert.equal(e.engine.store.get("ask", open.id).revision, relabelled.revision);
});

/** A long project name (the project schema's 80 characters at most) and a long release branch (fictional). */
const LONG_PROJECT = "Storefront checkout and pricing pages for the spring catalogue relaunch";
const LONG_BRANCH = "release/2027-spring-catalogue-checkout-pricing-and-localisation";

test("ship outcomes: one task, several in one place, several places; whole however long the names", () => {
  assert.equal(shipOutcome([{ project: "Web app", baseBranch: "main" }]), "Ship to Web app main");
  assert.equal(shipOutcome([{ project: null, baseBranch: "master" }]), "Ship to master");
  assert.equal(shipOutcome([{ project: null, baseBranch: null }]), "Ship to its base branch");
  assert.equal(shipOutcome([{ project: "Web app", baseBranch: "main" }, { project: "Web app", baseBranch: "main" }]), "Ship 2 tasks to Web app main");
  assert.equal(shipOutcome([{ project: "Web app", baseBranch: "main" }, { project: "Docs", baseBranch: "main" }]), "Ship 2 tasks to their base branches");
  // Never clipped: the destination branch always ends it.
  const outcome = shipOutcome([{ project: LONG_PROJECT, baseBranch: LONG_BRANCH }]);
  assert.equal(outcome, `Ship to ${LONG_PROJECT} ${LONG_BRANCH}`);
  assert.ok(outcome.length > 120);
  assert.equal(
    shipOutcome([{ project: LONG_PROJECT, baseBranch: LONG_BRANCH }, { project: LONG_PROJECT, baseBranch: LONG_BRANCH }]),
    `Ship 2 tasks to ${LONG_PROJECT} ${LONG_BRANCH}`,
  );
  const base = {
    scope: { actionClass: SHIP_ACTION, targets: ["t_1"], members: ["m"], expiresAt: "", uses: 1 },
    options: [
      { id: "a", label: "Approve", effect: "", tier: "confirm" as const, recommended: true, action: "answer" as const },
      { id: "b", label: "Approve later", effect: "", tier: "confirm" as const, recommended: false, action: "answer" as const },
    ],
    confirmLabel: "Apply this action",
  };
  assert.equal(shipLabels(base, [{ project: "Web app", baseBranch: "main" }]), null, "two approving options keep their own words");
  assert.equal(shipLabels({ ...base, scope: { ...base.scope, actionClass: "external-send" } }, [{ project: "Web app", baseBranch: "main" }]), null);
  assert.equal(shipLabels({ ...base, options: [base.options[0]] }, []), null, "unknown tasks: no label");
  // The whole outcome for the owner; bounded copies only where 0.3.0 reads.
  const labels = shipLabels({ ...base, options: [base.options[0]] }, [{ project: LONG_PROJECT, baseBranch: LONG_BRANCH }])!;
  assert.equal(optionLabel(labels.options[0]), outcome);
  assert.equal((labels.options[0] as { fullLabel?: string | null }).fullLabel, outcome);
  assert.ok(labels.options[0].label.length <= LABEL_MAX);
  assert.equal(askConfirmLabel(labels), outcome);
  assert.ok(labels.confirmLabel.length <= CONFIRM_LABEL_MAX);
});

test("long labels stay whole end to end: the tool, the stored ask, the relabel and what the owner reads", async (t) => {
  const e = await setup(t);
  answerHeads(e.env, () => HEAD_A);
  e.env.store.addOrchestrator("home-store", { id: "storefront", name: LONG_PROJECT });
  const task = await insertShipTask(e.env, "t_relaunch", "home-web", "Checkout relaunch");
  e.env.store.update(task.id, { boatProject: "storefront", baseBranch: LONG_BRANCH });
  const outcome = `Ship to ${LONG_PROJECT} ${LONG_BRANCH}`;
  const created = (JSON.parse(
    await e.tool("team_create_ask", {
      memberId: e.lead.id, verb: "Approve", title: "Ship the checkout relaunch", unblocks: "Shipping it", secondary: "Deny",
      options: [{ id: "approve", label: "Approve", effect: "Push to the release branch.", tier: "confirm", recommended: true }],
      recommendedBecause: "its review approved it",
      scope: { actionClass: SHIP_ACTION, targets: [task.id], members: [e.lead.id], uses: 1, expiresAt: new Date(Date.now() + DAY).toISOString() },
    }),
  ) as { ask: Ask }).ask;
  const approve = created.options.find((o) => o.id === "approve")!;
  assert.equal(optionLabel(approve), outcome, "the button's whole outcome, branch included");
  assert.equal(askConfirmLabel(created), outcome, "and the confirm's");
  // What a 0.3.0 install reads stays within its bounds.
  assert.ok(approve.label.length <= LABEL_MAX && created.confirmLabel.length <= CONFIRM_LABEL_MAX);
  askSchema.parse(e.engine.store.get("ask", created.id));
  // An agent's own long label (a Decide option) is kept whole too.
  const sentence = "Run the Safari check with WebKit in Iris's sandbox, attach screenshots of every breakpoint and post them in the thread";
  const decide = (JSON.parse(
    await e.tool("team_create_ask", ask(e.lead.id, [option("webkit", sentence, true), option("wait", "Wait for the build Mac", false)], { recommendedBecause: "the release is tomorrow" })),
  ) as { ask: Ask }).ask;
  assert.equal(optionLabel(decide.options[0]), sentence);
  assert.ok(decide.options[0].label.length <= LABEL_MAX);
  // An older open ship ask is relabelled with the whole outcome.
  const older = e.engine.createAsk({
    memberId: e.lead.id, verb: "Approve", title: "Ship the checkout relaunch again", unblocks: "Shipping it", secondary: "Deny",
    options: [{ id: "approve", label: "Ship", effect: "Push.", tier: "confirm" }],
    scope: { actionClass: SHIP_ACTION, targets: [task.id], members: [e.lead.id], uses: 1, expiresAt: new Date(Date.now() + DAY).toISOString() },
  });
  await e.team.prepare();
  const relabelled = e.engine.store.get("ask", older.id);
  assert.equal(optionLabel(relabelled.options[0]), outcome);
  assert.equal(askConfirmLabel(relabelled), outcome);
  // The tray's button and the confirm say it whole.
  const tapped = (await e.rpc<{ ask: Ask }>("answerAsk", { askId: created.id, revision: created.revision, option: "approve", surface: "tray" })).ask;
  assert.equal(confirmButtonLabel(tapped, e.lead), outcome);
});

test("the chief recommends on an ask whose asker recommended nothing; the card shows it, nothing is answered", async (t) => {
  const e = await setup(t);
  // An older ask, raised before every ask had to recommend one option.
  const older = e.engine.createAsk(ask(e.lead.id, [option("a", "Use three cards"), option("b", "Use a table")]));
  // Only the chief.
  assert.match(await e.tool("team_recommend", { askId: older.id, option: "a", because: "it reads best" }, "home-web"), /Only the chief/);
  assert.match(await e.tool("team_recommend", { askId: older.id, option: "c", because: "it reads best" }, "home-chief"), /Name one of this ask's options/);
  const recorded = JSON.parse(await e.tool("team_recommend", { askId: older.id, option: "Use a table", because: "Because the prices compare side by side." }, "home-chief")) as { ask: Pick<Ask, "id" | "chiefRecommends"> };
  assert.deepEqual(
    { option: recorded.ask.chiefRecommends?.option, because: recorded.ask.chiefRecommends?.because, by: recorded.ask.chiefRecommends?.memberId },
    { option: "b", because: "the prices compare side by side", by: e.chief.id },
  );
  const after = e.engine.store.get("ask", older.id);
  assert.equal(after.state, "open", "a recommendation never answers");
  assert.equal(after.answer, null);
  // An ask whose asker recommends: that recommendation stands.
  const own = e.engine.createAsk(ask(e.lead.id, [option("a", "Use three cards", true), option("b", "Use a table", false)], { recommendedBecause: "it reads best" }));
  assert.match(await e.tool("team_recommend", { askId: own.id, option: "b", because: "it compares" }, "home-chief"), /already recommends Use three cards/);
  // Not open any more: nothing changes.
  const answered = tapAnswer(e.engine, { askId: own.id, revision: own.revision, option: "a", text: "", surface: "tray" }).ask;
  assert.match(await e.tool("team_recommend", { askId: answered.id, option: "b", because: "it compares" }, "home-chief"), /isn't open any more/);
});

test("adopted decisions take the orchestrator's recommendation and its reason; a review's Merge waits for an approving review", () => {
  assert.deepEqual(nativeRecommendation({ options: ["Ship it", "Let it go"], recommendation: "Ship it: the review passed." }), { index: 0, because: "the review passed" });
  assert.deepEqual(nativeRecommendation({ options: ["Ship it", "Let it go"], recommendation: "Let it go — The work moved to another task" }), { index: 1, because: "the work moved to another task" });
  assert.deepEqual(nativeRecommendation({ options: ["Ship it", "Let it go"], recommendation: "Ship it" }), { index: 0, because: "" });
  assert.deepEqual(
    nativeRecommendation({ options: ["Ship it", "Let it go"], optionDetails: [{ label: "Ship it" }, { label: "Let it go", recommended: true }], recommendation: "Close it out" }),
    { index: 1, because: "" },
  );
  assert.equal(nativeRecommendation({ options: ["Ship it", "Let it go"], recommendation: "Wake its preview first" }), null);
  // No options of its own: the recommendation is the one option.
  assert.deepEqual(nativeRecommendation({ options: [], recommendation: "Restart the API" }), { index: 0, because: "" });
  assert.equal(nativeRecommendation({ options: [], recommendation: "" }), null);
  assert.equal(becauseText("Because It's ready."), "it's ready");
  assert.equal(becauseText("Iris's sandbox has WebKit"), "Iris's sandbox has WebKit", "names keep their capital");
  assert.equal(mergeLabel("https://github.com/acme/web/pull/126", "main"), "Merge PR #126 into main");
  assert.equal(mergeLabel(null, null), "Merge the pull request into its base branch");
});

test("a ship confirm wakes a stopped sandbox and reads its commits; only if that fails does it say so, plainly", async (t) => {
  const e = await setup(t);
  const task = await insertShipTask(e.env, "t_sticky", "home-web", "Sticky header");
  const sandbox = e.env.boat.addSandbox(task.sandboxId!, "default", "stopped");
  // The sandbox answers once it runs, never while stopped.
  answerHeads(e.env, () => (sandbox.state === "stopped" ? null : HEAD_A));
  const raise = async () =>
    (JSON.parse(
      await e.tool("team_create_ask", {
        memberId: e.lead.id, verb: "Approve", title: "Ship the sticky header", unblocks: "Shipping it", secondary: "Deny",
        options: [{ id: "approve", label: "Approve", effect: "Push to main. It can't be undone.", tier: "confirm", recommended: true }],
        recommendedBecause: "its review approved it",
        scope: { actionClass: SHIP_ACTION, targets: ["t_sticky"], members: [e.lead.id], uses: 1, expiresAt: new Date(Date.now() + DAY).toISOString() },
      }),
    ) as { ask: Ask }).ask;
  const first = await raise();
  // The tap itself doesn't wait for a wake; the confirm, as it opens, does.
  const answered = await e.rpc<{ ask: Ask; message: string }>("answerAsk", { askId: first.id, revision: first.revision, option: "approve", surface: "tray" });
  assert.equal(answered.ask.state, "confirming");
  assert.equal(e.env.boat.calls.filter((c) => c.startsWith("resume")).length, 0);
  const opened = await e.rpc<{ ask: Ask; confirmToken: string }>("openAskConfirm", { askId: first.id, revision: answered.ask.revision });
  assert.equal(e.env.boat.calls.filter((c) => c.startsWith(`resume ${task.sandboxId}`)).length, 1, "woken once");
  assert.equal(opened.ask.work?.[0]?.repos[0]?.head, HEAD_A, "and read");
  await e.rpc("confirmAsk", { askId: first.id, revision: opened.ask.revision, confirmToken: opened.confirmToken });
  assert.equal(e.engine.store.list("grant").length, 1);

  // A sandbox that won't wake: one resume, then the plain reason, and no homework.
  sandbox.state = "stopped";
  e.env.boat.resumeError = () => new Error("boat refused the resume");
  const second = await raise();
  const tapped = await e.rpc<{ ask: Ask }>("answerAsk", { askId: second.id, revision: second.revision, option: "approve", surface: "tray" });
  const before = e.env.boat.calls.filter((c) => c.startsWith("resume")).length;
  await assert.rejects(
    e.rpc("openAskConfirm", { askId: second.id, revision: tapped.ask.revision }),
    (error: Error) => error.message === shipReadError("Sticky header", { stopped: true, woke: false }),
  );
  assert.equal(e.env.boat.calls.filter((c) => c.startsWith("resume")).length, before + 1, "one try, not a loop");
  assert.doesNotMatch(shipReadError("Sticky header", { stopped: true, woke: false }), /Resume it/);
  assert.equal(e.engine.store.get("ask", second.id).state, "confirming", "still the confirm the owner tapped into");
});

test("two tasks on one sandbox: one wake, and each confirm shows its own task's commits", async (t) => {
  const e = await setup(t);
  // A shared sandbox (a Mac, say) with a checkout per task, stopped.
  const first = await insertShipTask(e.env, "t_header", "home-web", "Sticky header");
  e.env.store.update(first.id, { sandboxId: "bx_shared", repoPath: "/home/user/work/web-header" });
  const second = await insertShipTask(e.env, "t_footer", "home-web", "Footer links");
  e.env.store.update(second.id, { sandboxId: "bx_shared", repoPath: "/home/user/work/web-footer" });
  const sandbox = e.env.boat.addSandbox("bx_shared", "default", "stopped");
  // Room to resume it beside the two sandboxes the launches made.
  e.env.boat.limitsValue = { ...e.env.boat.limitsValue, maxActiveSandboxes: 5 };
  // Each checkout has its own head; nothing answers while the sandbox is stopped.
  const previous = e.env.boat.execResult;
  e.env.boat.execResult = (script) => {
    if (!script.includes("BOAT_HEAD")) return previous(script);
    if (sandbox.state === "stopped") return { exitCode: 1, stdout: "", stderr: "stopped" };
    return { exitCode: 0, stdout: headsOutput(script.includes("/web-header") ? HEAD_A : HEAD_B), stderr: "" };
  };
  const raise = async (taskId: string, title: string) =>
    (JSON.parse(
      await e.tool("team_create_ask", {
        memberId: e.lead.id, verb: "Approve", title, unblocks: "Shipping it", secondary: "Deny",
        options: [{ id: "approve", label: "Approve", effect: "Push to main. It can't be undone.", tier: "confirm", recommended: true }],
        recommendedBecause: "its review approved it",
        scope: { actionClass: SHIP_ACTION, targets: [taskId], members: [e.lead.id], uses: 1, expiresAt: new Date(Date.now() + DAY).toISOString() },
      }),
    ) as { ask: Ask }).ask;
  const header = await raise("t_header", "Ship the sticky header");
  const footer = await raise("t_footer", "Ship the footer links");
  const tap = async (ask: Ask) =>
    (await e.rpc<{ ask: Ask }>("answerAsk", { askId: ask.id, revision: ask.revision, option: "approve", surface: "tray" })).ask;
  const [headerTapped, footerTapped] = [await tap(header), await tap(footer)];
  // Both confirms open at once while the sandbox is still coming back.
  let release!: () => void;
  e.env.boat.resumeGate = new Promise<void>((resolve) => (release = resolve));
  const opening = Promise.all([
    e.rpc<{ ask: Ask }>("openAskConfirm", { askId: header.id, revision: headerTapped.revision }),
    e.rpc<{ ask: Ask }>("openAskConfirm", { askId: footer.id, revision: footerTapped.revision }),
  ]);
  for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r));
  release();
  const [headerOpened, footerOpened] = await opening;
  assert.equal(e.env.boat.calls.filter((c) => c.startsWith("resume bx_shared")).length, 1, "one wake for the shared sandbox");
  assert.equal(headerOpened.ask.work?.[0]?.taskId, "t_header");
  assert.equal(headerOpened.ask.work?.[0]?.repos[0]?.head, HEAD_A, "the header's own commits");
  assert.equal(footerOpened.ask.work?.[0]?.taskId, "t_footer");
  assert.equal(footerOpened.ask.work?.[0]?.repos[0]?.head, HEAD_B, "the footer's own commits, never the header's");
  assert.equal(footerOpened.ask.work?.[0]?.repos[0]?.path, "/home/user/work/web-footer");
});

test("a ship ask for a task from before Team leaves the tray once the task ships, with no board entry to go by", async (t) => {
  const e = await setup(t);
  // Ready before Team was turned on: the mirror keeps it off the board (historical), so no projection exists.
  const task = await insertShipTask(e.env, "t_autoship_fix", "home-web", "Fix the auto-ship check");
  e.env.store.update(task.id, { readyAt: new Date(Date.now() - 3_600_000).toISOString() });
  await e.team.prepare();
  const ask = (JSON.parse(
    await e.tool("team_create_ask", {
      memberId: e.lead.id, verb: "Approve", title: "Ship the auto-ship check fix to main", unblocks: "Shipping it", secondary: "Deny",
      options: [{ id: "approve", label: "Approve", effect: "Push to main. It can't be undone.", tier: "confirm", recommended: true }],
      recommendedBecause: "its review approved it",
      scope: { actionClass: SHIP_ACTION, targets: [task.id], members: [e.lead.id], uses: 1, expiresAt: new Date(Date.now() + DAY).toISOString() },
    }),
  ) as { ask: Ask }).ask;
  const read = () => e.rpc<TeamState>("teamState", null);
  let state = await read();
  assert.ok(!state.assignments.some((a) => a.taskIds.includes(task.id)), "no board entry for a task from before Team");
  assert.deepEqual(state.finishedAsks, []);
  assert.ok(trayModel(state, Date.now())!.rows.some((a) => a.id === ask.id), "waiting while it hasn't shipped");
  assert.ok(state.yourMove.some((row) => row.askId === ask.id));
  // It ships (outside this ask, as the reviewer saw this morning).
  e.env.store.addEvent(task.id, "shipped", "Shipped 4f2c9a1 to main");
  state = await read();
  assert.ok(!(trayModel(state, Date.now())?.rows ?? []).some((a) => a.id === ask.id), "gone from the tray");
  assert.equal(stripModel(state, ask.threadId!, Date.now()), null, "and from the strip");
  assert.ok(!state.yourMove.some((row) => row.askId === ask.id), "and from Your move, so the tile doesn't count it");
  // Team's own pass (src/team/stale-asks.ts) retires it with a plain reason, so nothing is left to hide.
  const retired = e.engine.store.get("ask", ask.id);
  assert.deepEqual([retired.state, retired.closedReason], ["retired", RETIRED_SHIPPED]);
  assert.deepEqual(state.finishedAsks, []);
  // Finished work that pass leaves open is hidden from the task's own record, not closed: here it
  // shipped after its ask was raised, and a new turn is running (the pass waits for that turn).
  const next = await insertShipTask(e.env, "t_autoship_docs", "home-web", "Document the auto-ship check");
  e.env.store.update(next.id, { readyAt: new Date(Date.now() - 3_600_000).toISOString() });
  await e.team.prepare();
  const docs = (JSON.parse(
    await e.tool("team_create_ask", {
      memberId: e.lead.id, verb: "Approve", title: "Ship the auto-ship check docs to main", unblocks: "Shipping it", secondary: "Deny",
      options: [{ id: "approve", label: "Approve", effect: "Push to main. It can't be undone.", tier: "confirm", recommended: true }],
      recommendedBecause: "its review approved it",
      scope: { actionClass: SHIP_ACTION, targets: [next.id], members: [e.lead.id], uses: 1, expiresAt: new Date(Date.now() + DAY).toISOString() },
    }),
  ) as { ask: Ask }).ask;
  e.env.store.addEvent(next.id, "shipped", "Shipped 9b1d2e3 to main");
  e.env.store.update(next.id, { status: "running" });
  state = await read();
  assert.deepEqual(state.finishedAsks, [docs.id], "finished, from the task's own record");
  assert.equal(askWorkDone(docs, state), true);
  assert.ok(!(trayModel(state, Date.now())?.rows ?? []).some((a) => a.id === docs.id), "gone from the tray");
  assert.equal(stripModel(state, docs.threadId!, Date.now()), null, "and from the strip");
  assert.ok(!state.yourMove.some((row) => row.askId === docs.id), "and from Your move");
  assert.equal(e.engine.store.get("ask", docs.id).state, "open", "hidden, not closed: the pass decides once that turn ends");
});

test("a ship ask over two tasks that names one in taskId waits until both ship; it isn't closed when the named one is done", async (t) => {
  const e = await setup(t);
  const header = await insertShipTask(e.env, "t_header", "home-web", "Make the header sticky");
  const footer = await insertShipTask(e.env, "t_footer", "home-web", "Fix the footer links");
  for (const task of [header, footer]) e.env.store.update(task.id, { readyAt: new Date(Date.now() - 3_600_000).toISOString() });
  await e.team.prepare();
  // The lead names both tasks in the scope, and the first one in taskId too.
  const ask = (JSON.parse(
    await e.tool("team_create_ask", {
      memberId: e.lead.id, taskId: header.id, verb: "Approve", title: "Ship the header and the footer fixes", unblocks: "Shipping both", secondary: "Deny",
      options: [{ id: "approve", label: "Approve", effect: "Push both tasks' commits to main. It can't be undone.", tier: "confirm", recommended: true }],
      recommendedBecause: "their reviews approved them",
      scope: { actionClass: SHIP_ACTION, targets: [header.id, footer.id], members: [e.lead.id], uses: 2, expiresAt: new Date(Date.now() + DAY).toISOString() },
    }),
  ) as { ask: Ask }).ask;
  assert.equal(ask.taskId, header.id);
  const read = () => e.rpc<TeamState>("teamState", null);
  let state = await read();
  // The ask stands for both tasks in Your move: no separate Ship row for either.
  assert.ok(state.yourMove.some((row) => row.askId === ask.id));
  assert.ok(!state.yourMove.some((row) => row.kind === "ship" && [header.id, footer.id].includes(row.taskId ?? "")));
  // Only the task it names in taskId ships, and closes as a ship does.
  e.env.store.addEvent(header.id, "shipped", "Shipped 4f2c9a1 to main");
  e.env.store.update(header.id, { status: "done" });
  state = await read();
  assert.equal(e.engine.store.get("ask", ask.id).state, "open", "not superseded: the footer still waits");
  assert.deepEqual(state.finishedAsks, [], "not finished: one of its two tasks hasn't shipped");
  assert.equal(askWorkDone(state.asks.find((a) => a.id === ask.id)!, state), false);
  assert.ok(trayModel(state, Date.now())!.rows.some((a) => a.id === ask.id), "still in the tray");
  assert.ok(stripModel(state, ask.threadId!, Date.now()), "and in the lead's strip");
  assert.ok(state.yourMove.some((row) => row.askId === ask.id), "and in Your move");
  assert.ok(!state.yourMove.some((row) => row.kind === "ship" && row.taskId === footer.id), "the footer still shows once, as this ask");
  // The other one ships: every target's work is on the base, so Team retires it with its reason.
  e.env.store.addEvent(footer.id, "shipped", "Shipped 7b1d0e2 to main");
  state = await read();
  const retired = e.engine.store.get("ask", ask.id);
  assert.deepEqual([retired.state, retired.closedReason], ["retired", RETIRED_SHIPPED]);
  assert.ok(!(trayModel(state, Date.now())?.rows ?? []).some((a) => a.id === ask.id), "gone from the tray");
  assert.ok(!state.yourMove.some((row) => row.askId === ask.id), "and from Your move");
});

test("finished work is read from the task: closed, merged, or shipped since its last turn or since the ask", () => {
  const asked = "2026-12-16T09:00:00.000Z";
  const idle = { status: "idle" as const, finishedAt: "2026-12-16T08:00:00.000Z", shippedAt: null, mergedAt: null };
  assert.equal(taskWorkDone(null, asked), false, "an unknown task is left to the ask's own checks");
  assert.equal(taskWorkDone(idle, asked), false);
  assert.equal(taskWorkDone({ ...idle, status: "done" }, asked), true);
  assert.equal(taskWorkDone({ ...idle, status: "cancelled" }, asked), true);
  assert.equal(taskWorkDone({ ...idle, mergedAt: "2026-12-16T08:30:00.000Z" }, asked), true, "its pull request merged");
  assert.equal(taskWorkDone({ ...idle, shippedAt: "2026-12-16T08:30:00.000Z" }, asked), true, "shipped since its last turn");
  assert.equal(taskWorkDone({ ...idle, shippedAt: "2026-12-16T07:30:00.000Z" }, asked), false, "shipped before its last turn: new work waits");
  assert.equal(
    taskWorkDone({ ...idle, status: "running", finishedAt: "2026-12-16T09:30:00.000Z", shippedAt: "2026-12-16T09:10:00.000Z" }, asked),
    true,
    "shipped after the ask was raised: the commits it asked about went out, even with a new turn running",
  );
  assert.equal(
    taskWorkDone({ ...idle, status: "running", shippedAt: "2026-12-16T08:30:00.000Z" }, asked),
    false,
    "a turn running now may be making new commits",
  );
  // An ask counts as finished only when every task it names is.
  const ask = (targets: string[], extra: Partial<Ask> = {}) =>
    ({ id: `k_${targets.join("_")}`, state: "open", taskId: null, createdAt: asked, after: { ranAt: null },
      scope: { actionClass: SHIP_ACTION, targets, members: ["m"], expiresAt: asked, uses: 1 }, ...extra }) as unknown as Ask;
  const facts = (id: string) => (id === "t_shipped" ? { ...idle, shippedAt: "2026-12-16T09:05:00.000Z" } : id === "t_open" ? idle : null);
  assert.deepEqual(
    finishedAsks([ask(["t_shipped"]), ask(["t_shipped", "t_open"]), ask(["t_open"]), ask(["t_shipped"], { id: "k_closed", state: "superseded" } as Partial<Ask>)], facts),
    ["k_t_shipped"],
  );
  // A merge ask names its task directly.
  assert.deepEqual(finishedAsks([ask([], { id: "k_merge", taskId: "t_shipped", scope: null })], facts), ["k_merge"]);
  // A ship ask goes by all its targets, even when it names one of them in taskId.
  assert.deepEqual(
    finishedAsks([
      ask(["t_shipped", "t_open"], { id: "k_names_shipped", taskId: "t_shipped" }),
      ask(["t_shipped"], { id: "k_names_open", taskId: "t_open" }),
    ], facts),
    ["k_names_open"],
  );
});
