// Entry points outside the Cloud agents page (web/entry-points.tsx): their
// pure logic (web/entry-logic.ts) and the RPC behind them (threadRoles,
// bbProjectRepo, setOrchestrator with a project and never for Team's chats,
// Ship from a task chat).
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";
import type { SandboxSizeDto, TaskDto, ThreadRoleDto } from "../contract.ts";
import type { Member } from "../contract-team.ts";
import plugin from "../server.ts";
import { TaskStore, type Task } from "../src/store.ts";
import { TEAM_CHAT_REFUSAL, teamChats } from "../src/team/chats.ts";
import {
  CLOUD_AGENT_PREFIX,
  coordinateAction,
  coordinateProject,
  manageFromStrip,
  prefixDraft,
  reviewFromChat,
  shipFromChat,
  sizeChipState,
  unprefixDraft,
} from "../web/entry-logic.ts";
import { createTestHost, memoryStore } from "./fakes.ts";
import { strictTeamSpawn } from "./team-spawn.ts";

// ------------------------------------------------------------------ logic

test("Send to a cloud agent puts the instruction first and moves mention pills along", () => {
  const mention = { from: 6, to: 12, label: "@notes", kind: "path" as const, path: "notes.md", source: "workspace" as const, entryKind: "file" as const };
  const draft = { text: "Check @notes for the bug", mentions: [mention] };
  const sent = prefixDraft(draft, CLOUD_AGENT_PREFIX);
  assert.equal(sent.text, `${CLOUD_AGENT_PREFIX}Check @notes for the bug`);
  assert.equal(sent.text.slice(sent.mentions[0]!.from, sent.mentions[0]!.to), "@notes");
  assert.equal(sent.mentions[0]!.path, "notes.md", "the pill keeps what it points at");
  assert.match(CLOUD_AGENT_PREFIX, /cloud agent/);
  assert.match(CLOUD_AGENT_PREFIX, /`bb boat task start`/);

  // A send that didn't go out gets its draft back as it was.
  assert.deepEqual(unprefixDraft(sent, CLOUD_AGENT_PREFIX), { text: draft.text, mentions: [mention] });
  assert.equal(unprefixDraft(draft, CLOUD_AGENT_PREFIX), null);
});

const task = (patch: Partial<TaskDto> = {}): TaskDto =>
  ({ id: "t_1", title: "Header", role: "implement", status: "idle", canShip: false, delivery: "pr", ...patch }) as TaskDto;
const taskRole = (patch: Partial<TaskDto> = {}): ThreadRoleDto => ({ kind: "task", task: task(patch) });

test("header actions: Ship when the task can ship, Request review on open tasks, nothing on other chats", () => {
  assert.equal(shipFromChat(taskRole({ canShip: true }))?.id, "t_1");
  assert.equal(shipFromChat(taskRole({ canShip: false })), null);
  assert.equal(shipFromChat({ kind: "orchestrator" }), null);
  assert.equal(shipFromChat(undefined), null);

  assert.deepEqual(reviewFromChat(taskRole())?.disabled, false);
  assert.equal(reviewFromChat(taskRole({ status: "running" }))?.disabled, true, "disabled while the agent works, as on the task page");
  assert.equal(reviewFromChat(taskRole({ status: "starting" }))?.disabled, true);
  assert.equal(reviewFromChat(taskRole({ role: "review" })), null, "a review isn't reviewed");
  assert.equal(reviewFromChat(taskRole({ status: "done" })), null);
  assert.equal(reviewFromChat(taskRole({ status: "cancelled" })), null);
  assert.equal(reviewFromChat(taskRole({ macRentalPending: true })), null, "pending rental has no work to review");
  assert.equal(reviewFromChat({ kind: "chat" }), null);
});

test("thread menu: plain chats can manage tasks, orchestrators can stop, task chats and Team's chats get neither", () => {
  assert.equal(coordinateAction({ kind: "chat" }, false), "coordinate");
  assert.equal(coordinateAction({ kind: "chat" }, true), null, "not from an archived chat");
  assert.equal(coordinateAction({ kind: "orchestrator" }, false), "stop");
  assert.equal(coordinateAction(taskRole(), false), null);
  assert.equal(coordinateAction({ kind: "team" }, false), null, "Team routes its own work");
  assert.equal(coordinateAction(undefined, false), null, "nothing while the role loads");
});

test("the task strip ends with Manage these tasks only in a plain chat that started 2+ tasks", () => {
  assert.equal(manageFromStrip({ kind: "chat" }, 2), true);
  assert.equal(manageFromStrip({ kind: "chat" }, 6), true);
  assert.equal(manageFromStrip({ kind: "chat" }, 1), false, "one task: the copy says these tasks");
  assert.equal(manageFromStrip({ kind: "chat" }, 0), false);
  assert.equal(manageFromStrip({ kind: "team" }, 6), false, "never in Team's chats");
  assert.equal(manageFromStrip({ kind: "orchestrator" }, 6), false, "it already manages them");
  assert.equal(manageFromStrip(taskRole(), 6), false);
  assert.equal(manageFromStrip(undefined, 6), false, "nothing while the role loads");
});

const member = (patch: Partial<Member>): Member => ({
  id: "m_chief",
  name: "Chief",
  role: "Chief of staff",
  kind: "lead",
  homeThreadId: null,
  previousHomeThreadIds: [],
  projectId: "proj_personal",
  orchestratorProjectId: null,
  standingInstructions: "",
  placement: "mac",
  status: "active",
  pauseRequested: false,
  availability: "available",
  avatar: { initials: "C", color: "violet" },
  revision: 0,
  createdAt: "2026-12-01T00:00:00.000Z",
  updatedAt: "2026-12-01T00:00:00.000Z",
  ...patch,
});

test("Team's chats: every member's home now and before, and assignment chats; only a project lead's may manage tasks again", () => {
  const store = memoryStore();
  assert.deepEqual(teamChats(store.team), { all: new Set(), refused: new Set() }, "no Team: no Team chats");
  store.team.put("member", member({ homeThreadId: "thr_chief", previousHomeThreadIds: ["thr_chief_before"] }));
  store.team.put("member", member({ id: "m_spec", kind: "specialist", name: "Spec", homeThreadId: "thr_spec" }));
  store.team.put("member", member({ id: "m_old", kind: "specialist", name: "Old", homeThreadId: "thr_old", status: "archived" }));
  store.team.put("member", member({ id: "m_new", kind: "specialist", name: "New", homeThreadId: null }));
  store.team.put("member", member({ id: "m_lead", kind: "project-lead", name: "Lead", homeThreadId: "thr_lead", status: "archived" }));
  assert.deepEqual(teamChats(store.team), {
    all: new Set(["thr_chief", "thr_chief_before", "thr_spec", "thr_old", "thr_lead"]),
    refused: new Set(["thr_chief", "thr_chief_before", "thr_spec", "thr_old"]),
  });

  // Assignments count by their chat; one in a project lead's chat doesn't stop Team adopting it again.
  const fake = {
    list: (kind: string) =>
      kind === "member"
        ? [member({ homeThreadId: "thr_chief" }), member({ id: "m_lead", kind: "project-lead", homeThreadId: "thr_lead" })]
        : [{ threadId: "thr_work" }, { threadId: null }, { threadId: "thr_lead" }],
  } as unknown as Parameters<typeof teamChats>[0];
  assert.deepEqual(teamChats(fake), { all: new Set(["thr_chief", "thr_lead", "thr_work"]), refused: new Set(["thr_chief", "thr_work"]) });
});

const size = (type: SandboxSizeDto["type"], available = true, reason: string | null = null): SandboxSizeDto => ({
  type,
  label: { small: "Small", default: "Default", large: "Large", xlarge: "XLarge" }[type],
  detail: "",
  available,
  reason,
});
const SIZES = [size("small"), size("default"), size("large", false, "needs a paid plan"), size("xlarge", false, null)];

test("the size chip reports the picked size, else lets the setting decide; sizes off the plan block the send", () => {
  // Nothing picked yet: {} (Size for chats on a Boat sandbox applies at creation), shown as that size.
  assert.deepEqual(sizeChipState(null, SIZES, "small"), { type: "small", picked: false, adopted: false, change: { status: "ready", value: {} } });
  assert.deepEqual(sizeChipState({}, SIZES, "default").type, "default");
  // Picked.
  assert.deepEqual(sizeChipState({ type: "default" }, SIZES, "small").change, { status: "ready", value: { type: "default" } });
  // A size the plan can't use (boat's reason, else a plain one).
  assert.deepEqual(sizeChipState({ type: "large" }, SIZES, "small").change, { status: "blocked", reason: "Large: needs a paid plan" });
  assert.deepEqual(sizeChipState({ type: "xlarge" }, SIZES, "small").change, { status: "blocked", reason: "XLarge isn't on your boat plan" });
  assert.equal(sizeChipState(null, SIZES, "large").change.status, "blocked", "the default itself can be off the plan");
  // boat couldn't be read: every size is allowed.
  assert.deepEqual(sizeChipState({ type: "xlarge" }, null, "small").change, { status: "ready", value: { type: "xlarge" } });
  // Junk is ignored; a prepared sandbox (a task chat's machine) keeps its inputs and has no size to pick.
  assert.deepEqual(sizeChipState({ type: "huge" }, SIZES, "small").change, { status: "ready", value: {} });
  assert.deepEqual(sizeChipState("small", SIZES, "small").change, { status: "ready", value: {} });
  const adopted = sizeChipState({ sandboxId: "bx_1", taskId: "t_1", extra: 1 }, SIZES, "small");
  assert.equal(adopted.adopted, true);
  assert.deepEqual(adopted.change, { status: "ready", value: { sandboxId: "bx_1", taskId: "t_1" } });
});

test("the project a chat coordinates: its own repo's, the only one, else the newest orchestrator's", () => {
  const projects = [{ id: "web" }, { id: "api" }];
  const orchestrators = [
    { projectId: "web", createdAt: "2026-11-01T00:00:00Z" },
    { projectId: "api", createdAt: "2026-11-03T00:00:00Z" },
    { projectId: "gone", createdAt: "2026-11-05T00:00:00Z" },
  ];
  assert.equal(coordinateProject({ matchId: "web", projects, orchestrators }), "web");
  assert.equal(coordinateProject({ matchId: null, projects, orchestrators }), "api");
  assert.equal(coordinateProject({ matchId: "gone", projects, orchestrators: [] }), null);
  assert.equal(coordinateProject({ matchId: null, projects: [{ id: "only" }], orchestrators }), "only");
  assert.equal(coordinateProject({ matchId: null, projects: [], orchestrators }), null);
});

// ------------------------------------------------------------------ RPC

const fakeBoat = fileURLToPath(new URL("../src/providers/boat/fixtures/fake-boat.mjs", import.meta.url));

async function setup() {
  const dir = mkdtempSync(join(tmpdir(), "boat-entry-test-"));
  const statePath = join(dir, "state.json");
  process.env.FAKE_BOAT_STATE = statePath;
  const { bb, harness } = await createTestHost({ pluginId: "boat", settings: { boatPath: fakeBoat, evidenceUploader: "" } });
  harness.sdk.stub("threads.get", async ({ threadId }: { threadId: string }) => ({ id: threadId, environmentId: null, deletedAt: null, archivedAt: null }));
  harness.sdk.stub("threads.send", async () => ({ ok: true, delivery: "sent" }));
  harness.sdk.stub("threads.updatePluginMetadata", async () => ({}));
  harness.sdk.stub("threads.getPluginMetadata", async () => ({}));
  harness.sdk.stub("system.config", async () => ({ primaryHostId: "host_1" }));
  await plugin(bb);
  const store = new TaskStore(() => bb.storage.database());
  for (const args of [
    ["--name", "Storefront", "--repo", "acme/storefront@master", "--delivery", "push"],
    ["--name", "Storefront and API", "--repo", "acme/web@main", "--repo", "acme/api@main"],
  ]) {
    const added = await harness.runCli(["project", "add", ...args]);
    assert.equal(added.exitCode, 0, added.stderr || added.stdout);
  }
  return { bb, harness, store, statePath };
}

/** A task chat's task, as the store holds one (task chats need bb Connect, which tests don't have). */
function chatTask(store: TaskStore, patch: Partial<Task> = {}): Task {
  const now = new Date().toISOString();
  const row: Task = {
    id: "t_chat01", title: "Header", role: "implement", status: "idle", orchestratorThreadId: "thr_plain", projectId: "storefront",
    repo: "acme/storefront", repoPath: "/home/user/work/storefront", branch: "boat/t_chat01-header", baseBranch: "master", sandboxId: "bx_test1",
    conversationId: null, promptId: null, provider: "claude", model: null, reasoningEffort: null, tier: null, reason: null, runner: "chat",
    threadId: "thr_worker", hostId: "host_1", environmentId: "env_1", readyAt: null, readyNote: null, delivery: "push", boatProject: null,
    environment: null, snapshot: null, extraRepos: [], brief: "b", parentTaskId: null, prUrl: null, result: null, error: null, turns: 1,
    ownsSandbox: true, createdAt: now, updatedAt: now, finishedAt: now, notifiedAt: now, unshipped: null, shipApproval: null,
    ...patch,
  };
  store.insert(row);
  store.addEvent(row.id, "chat", row.threadId!);
  return row;
}

type Roles = Record<string, ThreadRoleDto>;

test("threadRoles tells task chats, orchestrators and plain chats apart", async (t) => {
  const { harness, store } = await setup();
  t.after(() => harness.lifecycle.dispose());
  chatTask(store);
  // A second chat in the task's workspace (New chat in the strip) is a task chat too.
  store.addEvent("t_chat01", "chat-extra", "thr_second");
  await harness.callRpc("setOrchestrator", { threadId: "thr_orch", on: true });

  const roles = (await harness.callRpc("threadRoles", { keys: ["thr_worker", "thr_second", "thr_orch", "thr_plain", "thr_unknown"] })) as Roles;
  assert.equal(roles.thr_worker?.kind, "task");
  assert.equal(roles.thr_worker?.kind === "task" && roles.thr_worker.task.id, "t_chat01");
  assert.equal(roles.thr_worker?.kind === "task" && roles.thr_worker.task.canShip, true);
  assert.equal(roles.thr_second?.kind, "task");
  assert.deepEqual(roles.thr_orch, { kind: "orchestrator" });
  assert.deepEqual(roles.thr_plain, { kind: "chat" }, "a chat that only started a task is a plain chat");
  assert.deepEqual(roles.thr_unknown, { kind: "chat" });
});

test("setOrchestrator: a chat manages tasks for a project, task chats can't, and it can stop", async (t) => {
  const { harness, store } = await setup();
  t.after(() => harness.lifecycle.dispose());
  chatTask(store);

  await harness.callRpc("setOrchestrator", { threadId: "thr_plain", on: true, project: { kind: "boat", id: "storefront" } });
  const listed = (await harness.callRpc("orchestrators", null)) as { orchestrators: { threadId: string; projectName: string | null }[] };
  assert.equal(listed.orchestrators.find((entry) => entry.threadId === "thr_plain")?.projectName, "Storefront");
  const metadata = harness.inspection.sdk.callsTo("threads.updatePluginMetadata").map((call) => call[0] as { threadId: string; set?: { role?: string; project?: { name?: string } } });
  assert.equal(metadata.at(-1)?.set?.role, "orchestrator");
  assert.equal(metadata.at(-1)?.set?.project?.name, "Storefront");
  // Its task now waits on it, so the chat isn't a plain chat any more.
  assert.deepEqual(((await harness.callRpc("threadRoles", { keys: ["thr_plain"] })) as Roles).thr_plain, { kind: "orchestrator" });

  await assert.rejects(harness.callRpc("setOrchestrator", { threadId: "thr_x", on: true, project: { kind: "boat", id: "nope" } }), /No project "nope"/);
  await assert.rejects(harness.callRpc("setOrchestrator", { threadId: "thr_worker", on: true }), /runs a task/);

  await harness.callRpc("setOrchestrator", { threadId: "thr_plain", on: false });
  const after = (await harness.callRpc("orchestrators", null)) as { orchestrators: { threadId: string }[] };
  assert.equal(after.orchestrators.some((entry) => entry.threadId === "thr_plain"), false);
  assert.deepEqual(((await harness.callRpc("threadRoles", { keys: ["thr_plain"] })) as Roles).thr_plain, { kind: "chat" });
});

test("Team's chats can't manage tasks: threadRoles says team, and setOrchestrator and the CLI refuse with a reason", async (t) => {
  const { harness, store } = await setup();
  t.after(() => harness.lifecycle.dispose());
  const roles = async (...keys: string[]) => (await harness.callRpc("threadRoles", { keys })) as Roles;
  const on = (threadId: string, project = "storefront") =>
    harness.callRpc("setOrchestrator", { threadId, on: true, project: { kind: "boat", id: project } });
  const refused = new RegExp(TEAM_CHAT_REFUSAL.message.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));

  // The chief's home chat, made by turning Team on.
  harness.sdk.stub("threads.spawn", strictTeamSpawn(async () => ({ thread: { id: "home-chief" } })));
  harness.sdk.stub("system.uiPreferences.list", async () => ({ preferences: {} }));
  await harness.callRpc("teamSave", { enabled: true, name: "Chief" });
  assert.equal(store.team.list("member").find((m) => m.kind === "lead")?.homeThreadId, "home-chief");
  store.team.put("member", member({ id: "m_spec", kind: "specialist", name: "Spec", homeThreadId: "thr_spec", previousHomeThreadIds: ["thr_spec_before"] }));
  store.team.put("member", member({ id: "m_lead", kind: "project-lead", name: "Lead", homeThreadId: "thr_lead", status: "archived", orchestratorProjectId: "storefront" }));

  assert.deepEqual(await roles("home-chief", "thr_spec", "thr_spec_before", "thr_lead", "thr_plain"), {
    "home-chief": { kind: "team" },
    thr_spec: { kind: "team" },
    thr_spec_before: { kind: "team" },
    thr_lead: { kind: "team" },
    thr_plain: { kind: "chat" },
  });

  // Refused with the reason, before anything changes.
  for (const threadId of ["home-chief", "thr_spec", "thr_spec_before"]) {
    await assert.rejects(on(threadId), refused, threadId);
    await assert.rejects(harness.callRpc("setOrchestrator", { threadId, on: true }), refused, `${threadId} without a project`);
  }
  const listed = (await harness.callRpc("orchestrators", null)) as { orchestrators: { threadId: string }[] };
  assert.deepEqual(listed.orchestrators.map((entry) => entry.threadId), []);
  assert.equal(harness.inspection.sdk.callsTo("threads.updatePluginMetadata").some((call) => (call[0] as { threadId: string }).threadId === "home-chief"), false);
  // The same from the command line (bb boat orchestrator on).
  const cli = await harness.runCli(["orchestrator", "on", "--thread", "home-chief"]);
  assert.notEqual(cli.exitCode, 0);
  assert.match(`${cli.stderr}${cli.stdout}`, refused);
  // Turning Team off doesn't make the chief's chat a plain one.
  await harness.callRpc("teamSave", { enabled: false });
  assert.deepEqual(await roles("home-chief"), { "home-chief": { kind: "team" } });
  await assert.rejects(on("home-chief"), refused);

  // Code can make a project lead's chat manage tasks again (Team adopts it again), and plain chats still can.
  await on("thr_lead");
  await on("thr_plain");
  assert.deepEqual(await roles("thr_lead", "thr_plain"), { thr_lead: { kind: "orchestrator" }, thr_plain: { kind: "orchestrator" } });

  // A Team chat that already is an orchestrator (from before this check) can change project and stop, not start again.
  store.addOrchestrator("thr_spec", null);
  assert.deepEqual(await roles("thr_spec"), { thr_spec: { kind: "orchestrator" } });
  await on("thr_spec", "storefront-and-api");
  await harness.callRpc("setOrchestrator", { threadId: "thr_spec", on: false });
  assert.deepEqual(await roles("thr_spec"), { thr_spec: { kind: "team" } });
  await assert.rejects(on("thr_spec"), refused);
});

test("a project lead's home chat that started 2+ tasks and isn't managing them offers nothing; a plain chat does", async (t) => {
  const { harness, store } = await setup();
  t.after(() => harness.lifecycle.dispose());
  // The real task strip and ⋯ menu items, fed with this host's own RPC answers.
  const dir = mkdtempSync(join(process.cwd(), ".manage-tasks-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const shim = resolve("test/fixtures/manage-tasks-sdk.tsx");
  await build({
    entryPoints: ["test/fixtures/manage-tasks-render.tsx"], outfile: join(dir, "render.mjs"), bundle: true, jsx: "automatic",
    platform: "node", format: "esm", packages: "external", logLevel: "silent", loader: { ".css": "empty" },
    plugins: [{ name: "render-only-host", setup(builder) {
      builder.onResolve({ filter: /^@get-bb\/plugin-sdk\/app$/ }, (args) => (args.importer === shim ? { path: args.path, external: true } : { path: shim }));
    } }],
  });
  const { renderChat } = (await import(pathToFileURL(join(dir, "render.mjs")).href)) as {
    renderChat(threadId: string, role: ThreadRoleDto, tasks: TaskDto[]): { strip: string; menu: string };
  };
  const started = (id: string, from: string) =>
    chatTask(store, { id, title: `Task ${id}`, threadId: `thr_${id}`, branch: `boat/${id}`, sandboxId: `bx_${id}`, orchestratorThreadId: from });

  // A project lead whose chat managed Storefront's tasks, then stopped: it isn't an orchestrator now.
  store.team.put("member", member({ id: "m_lead", kind: "project-lead", name: "Lead", homeThreadId: "thr_lead", status: "archived", orchestratorProjectId: "storefront" }));
  for (const [id, from] of [["t_lead01", "thr_lead"], ["t_lead02", "thr_lead"], ["t_plain1", "thr_plain"], ["t_plain2", "thr_plain"]] as const) started(id, from);
  const keys = ["thr_lead", "thr_plain"];
  const roles = (await harness.callRpc("threadRoles", { keys })) as Roles;
  const tasks = (await harness.callRpc("tasksByThread", { keys })) as Record<string, TaskDto[]>;
  assert.equal(tasks.thr_lead?.length, 2);
  const expected: Roles = { thr_lead: { kind: "team" }, thr_plain: { kind: "chat" } };
  assert.deepEqual(roles, expected);

  const lead = renderChat("thr_lead", roles.thr_lead!, tasks.thr_lead!);
  assert.match(lead.strip, /Task t_lead01/, "its tasks are listed");
  assert.match(lead.strip, /Task t_lead02/);
  assert.doesNotMatch(lead.strip, /Manage these tasks/);
  assert.doesNotMatch(lead.menu, /Manage tasks|Coordinate/);

  const plain = renderChat("thr_plain", roles.thr_plain!, tasks.thr_plain!);
  assert.match(plain.strip, /Manage these tasks from this chat…/);
  assert.match(plain.strip, /Gets each one reviewed\. You get questions and finished work\./);
  assert.match(plain.menu, /Manage tasks from this chat…/);

  // Hiding it doesn't block Team's own path: code can still make the lead's chat manage tasks again.
  await harness.callRpc("setOrchestrator", { threadId: "thr_lead", on: true, project: { kind: "boat", id: "storefront" } });
  const again = (await harness.callRpc("threadRoles", { keys: ["thr_lead"] })) as Roles;
  assert.deepEqual(again.thr_lead, { kind: "orchestrator" });
  const managing = renderChat("thr_lead", again.thr_lead!, tasks.thr_lead!);
  assert.doesNotMatch(managing.strip, /Manage these tasks/);
  assert.match(managing.menu, /Stop managing tasks…/);
});

test("bbProjectRepo finds a bb project's repo and the project that has it", async (t) => {
  const { harness } = await setup();
  t.after(() => harness.lifecycle.dispose());
  harness.sdk.stub("projects.list", async () => [
    { id: "proj_store", name: "Storefront", gitRemoteUrl: "git@github.com:acme/storefront.git" },
    { id: "proj_api", name: "API", gitRemoteUrl: "https://github.com/acme/api.git" },
    { id: "proj_other", name: "Other", gitRemoteUrl: "https://github.com/acme/other" },
    { id: "proj_personal", name: "Personal", gitRemoteUrl: null },
  ]);
  const repo = (bbProjectId: string) => harness.callRpc("bbProjectRepo", { bbProjectId });
  assert.deepEqual(await repo("proj_store"), { repo: "acme/storefront", projectId: "storefront" });
  assert.deepEqual(await repo("proj_api"), { repo: "acme/api", projectId: "storefront-and-api" }, "a project's second repo counts too");
  assert.deepEqual(await repo("proj_other"), { repo: "acme/other", projectId: null });
  assert.deepEqual(await repo("proj_personal"), { repo: null, projectId: null });
  assert.deepEqual(await repo("proj_missing"), { repo: null, projectId: null });
});

test("the old Ship RPC cannot bypass the in-thread confirmation", async (t) => {
  const { harness, store, statePath } = await setup();
  t.after(() => harness.lifecycle.dispose());
  // The task's sandbox, as boat knows it.
  const state = (existsSync(statePath) ? JSON.parse(readFileSync(statePath, "utf8")) : { sandboxes: {}, convos: {}, calls: [], next: 2 }) as {
    sandboxes: Record<string, unknown>;
  };
  state.sandboxes.bx_test1 = { id: "bx_test1", name: "t_chat01", state: "idle", health: "ok", createdAt: new Date().toISOString() };
  writeFileSync(statePath, JSON.stringify(state));
  chatTask(store);

  await assert.rejects(harness.callRpc("shipTask", { id: "t_chat01", from: "chat" }), /confirm it in the task chat/);
  assert.equal(store.latestEvent("t_chat01", "shipped"), null);
  assert.equal(store.get("t_chat01")?.status, "idle");
});

test("native size changes preserve snapshots and prepared sandbox keep flags", () => {
  assert.deepEqual(sizeChipState({ type: "default", snapshot: "repo-base" }, SIZES, "small").change, { status: "ready", value: { type: "default", snapshot: "repo-base" } });
  assert.deepEqual(sizeChipState({ sandboxId: "bx_ready", taskId: "t_1234", keepSandbox: true }, SIZES, "small").change, { status: "ready", value: { sandboxId: "bx_ready", taskId: "t_1234", keepSandbox: true } });
});

test("native size changes preserve only validated explicit reviewer policy", () => {
  assert.deepEqual(sizeChipState({type:"default",reviewer:"none",snapshot:"repo-base"}, SIZES,"small").change,{status:"ready",value:{type:"default",reviewer:"none",snapshot:"repo-base"}});
  assert.deepEqual(sizeChipState({type:"default",reviewer:"untrusted"}, SIZES,"small").change,{status:"ready",value:{type:"default"}});
});
