// The composer's offer to coordinate from a chat (src/coordinate-offer.ts):
// which chats get it (never Team's own), and dismissals that stick per chat.
// The RPC behind it is in test/entry-points.test.ts.
import assert from "node:assert/strict";
import { test } from "node:test";
import type { Member } from "../contract-team.ts";
import {
  COORDINATE_OFFER_KEY,
  MAX_DISMISSED,
  coordinateOffers,
  createDismisser,
  offersCoordination,
  readDismissed,
  teamThreadIds,
} from "../src/coordinate-offer.ts";
import { memoryStore } from "./fakes.ts";

function memoryKv(initial: Record<string, unknown> = {}) {
  const values = new Map<string, unknown>(Object.entries(initial));
  return {
    values,
    async get<T>(key: string) {
      // A tick, so two dismissals at once really interleave.
      await new Promise((resolve) => setImmediate(resolve));
      return values.get(key) as T | undefined;
    },
    async set(key: string, value: unknown) {
      await new Promise((resolve) => setImmediate(resolve));
      values.set(key, value);
    },
  };
}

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

test("only a plain chat that started 2+ tasks is offered, never a Team chat or one where it was dismissed", () => {
  const base = { role: "chat" as const, tasks: 2, team: false, dismissed: false };
  assert.equal(offersCoordination(base), true);
  assert.equal(offersCoordination({ ...base, tasks: 6 }), true);
  assert.equal(offersCoordination({ ...base, tasks: 1 }), false, "one task isn't worth coordinating");
  assert.equal(offersCoordination({ ...base, tasks: 0 }), false);
  assert.equal(offersCoordination({ ...base, role: "orchestrator" }), false, "it already coordinates");
  assert.equal(offersCoordination({ ...base, role: "task" }), false, "a task chat can't coordinate");
  assert.equal(offersCoordination({ ...base, team: true }), false, "Team routes its own work");
  assert.equal(offersCoordination({ ...base, dismissed: true }), false);
});

test("Team's chats: every member's home, now and before, archived ones too, and the chats assignments run in", () => {
  const store = memoryStore();
  assert.deepEqual(teamThreadIds(store.team), new Set(), "no Team: no Team chats");
  store.team.put("member", member({ homeThreadId: "thr_chief", previousHomeThreadIds: ["thr_chief_before"] }));
  store.team.put("member", member({ id: "m_spec", kind: "specialist", name: "Spec", homeThreadId: "thr_spec" }));
  store.team.put("member", member({ id: "m_lead", kind: "project-lead", name: "Lead", homeThreadId: "thr_lead", status: "archived" }));
  store.team.put("member", member({ id: "m_new", kind: "specialist", name: "New", homeThreadId: null }));
  assert.deepEqual(teamThreadIds(store.team), new Set(["thr_chief", "thr_chief_before", "thr_spec", "thr_lead"]));

  // Assignments (only their thread matters here).
  const fake = {
    list: (kind: string) =>
      kind === "member"
        ? [member({ homeThreadId: "thr_chief" })]
        : [{ threadId: "thr_work" }, { threadId: null }],
  } as unknown as Parameters<typeof teamThreadIds>[0];
  assert.deepEqual(teamThreadIds(fake), new Set(["thr_chief", "thr_work"]));
});

test("the offers per chat: the count for plain chats, null for the rest; nothing if Team can't be read", () => {
  const store = memoryStore();
  store.team.put("member", member({ homeThreadId: "thr_chief" }));
  const started: Record<string, number> = { thr_plain: 6, thr_one: 1, thr_chief: 4, thr_done: 3, thr_orch: 5, thr_task: 2 };
  const deps = {
    orchestrators: new Set(["thr_orch"]),
    runsTask: (threadId: string) => threadId === "thr_task",
    started: (threadId: string) => started[threadId] ?? 0,
    team: store.team,
    dismissed: new Set(["thr_done"]),
  };
  assert.deepEqual(coordinateOffers(["thr_plain", "thr_one", "thr_chief", "thr_done", "thr_orch", "thr_task", "thr_new"], deps), {
    thr_plain: { tasks: 6 },
    thr_one: null,
    thr_chief: null,
    thr_done: null,
    thr_orch: null,
    thr_task: null,
    thr_new: null,
  });

  // Team's records unreadable: no chat is offered (so a Team chat never is).
  const broken = { list: () => { throw new Error("no such table: team_records"); } } as unknown as Parameters<typeof teamThreadIds>[0];
  assert.deepEqual(coordinateOffers(["thr_plain"], { ...deps, team: broken }), { thr_plain: null });
});

test("a dismissal sticks per chat, two at once both stick, and only the newest are kept", async () => {
  const kv = memoryKv();
  assert.deepEqual(await readDismissed(kv), []);
  const dismiss = createDismisser(kv);
  await dismiss("thr_a");
  assert.deepEqual(await readDismissed(kv), ["thr_a"]);
  assert.deepEqual(kv.values.get(COORDINATE_OFFER_KEY), ["thr_a"], "kept in the plugin's kv");

  // Two windows at once: neither is lost.
  await Promise.all([dismiss("thr_b"), dismiss("thr_c")]);
  assert.deepEqual(await readDismissed(kv), ["thr_a", "thr_b", "thr_c"]);

  // Again in the same chat: once, moved to the newest.
  await dismiss("thr_a");
  assert.deepEqual(await readDismissed(kv), ["thr_b", "thr_c", "thr_a"]);

  // Junk is left out; a kv that can't be read: nothing dismissed.
  assert.deepEqual(await readDismissed(memoryKv({ [COORDINATE_OFFER_KEY]: "thr_a" })), []);
  assert.deepEqual(await readDismissed(memoryKv({ [COORDINATE_OFFER_KEY]: ["thr_a", 7, "", null, "x".repeat(201)] })), ["thr_a"]);
  assert.deepEqual(await readDismissed({ get: async () => Promise.reject(new Error("locked")) }), []);

  // A failed save is reported, and the next one still runs.
  let fail = true;
  const flaky = {
    get: kv.get,
    set: async (key: string, value: unknown) => {
      if (fail) throw new Error("disk full");
      await kv.set(key, value);
    },
  };
  const dismissFlaky = createDismisser(flaky);
  await assert.rejects(dismissFlaky("thr_d"), /disk full/);
  fail = false;
  await dismissFlaky("thr_e");
  assert.deepEqual((await readDismissed(kv)).at(-1), "thr_e");

  // Full: the oldest go.
  const full = memoryKv({ [COORDINATE_OFFER_KEY]: Array.from({ length: MAX_DISMISSED }, (_, i) => `thr_${i}`) });
  await createDismisser(full)("thr_last");
  const kept = await readDismissed(full);
  assert.equal(kept.length, MAX_DISMISSED);
  assert.equal(kept[0], "thr_1");
  assert.equal(kept.at(-1), "thr_last");
});
