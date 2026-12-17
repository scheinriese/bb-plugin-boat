import assert from "node:assert/strict";
import { test } from "node:test";
import { createQuotaReader, quotaLine, type Quotas } from "../src/quota.ts";
import { nextForNewWork } from "../src/relay.ts";
import { refreshUsage } from "../src/rpc-usage.ts";
import { USAGE_REFRESH_INTERVAL_MS } from "../src/usage-refresh.ts";
import { TaskError } from "../src/service.ts";
import { defaultSettings, makeService } from "./fakes.ts";

const MINUTE = 60_000;
const brief = { title: "Header", role: "implement" as const, brief: "Update the header.", repo: "acme/web", orchestratorThreadId: "thr_orch" };
const settings = defaultSettings();
settings.relay = { ...settings.relay, enabled: true, switchAtPercent: 95, paidClaudeFallback: true, paidClaudeHeadless: true };

function pool(observedAt: number | string | null, options: { hit?: boolean; cachedStatus?: string; cachedUsed?: number; fail?: boolean; wait?: Promise<void> } = {}) {
  const calls: boolean[] = [];
  const signals: (AbortSignal | undefined)[] = [];
  const bb = { sdk: { plugins: { async callRpc({ method, input, signal }: { method: string; input: { refresh?: boolean }; signal?: AbortSignal }) {
    if (method === "status.get") return { routing: { claude: true }, accounts: [{ id: "c1", provider: "claude", status: "ready" }] };
    if (method.endsWith("listResources")) return { resources: [{ id: "c1", providerId: "claude-code" }] };
    calls.push(input.refresh === true);
    if (input.refresh) { signals.push(signal); await options.wait; }
    if (input.refresh && options.fail !== false) return { usage: { status: "error", message: "Anthropic is rate-limiting usage checks for this account." } };
    return { observedAt, usage: { status: options.cachedStatus ?? "ok", windows: [{ label: "Weekly limit", usedPercent: options.cachedUsed ?? 11, resetsAt: "2027-01-05T00:00:00Z" }] } };
  } } } };
  const reader = createQuotaReader(bb as never, { sources: ["account-pool"], limits: async () => options.hit ? { claude: Date.now() + 60 * MINUTE } : {} });
  return { reader, calls, bb, signals };
}

test("a rate-limited fresh read uses the 10-minute-old reading for dispatch and follow-ups", async () => {
  const at = Date.now() - 10 * MINUTE;
  const { reader, calls } = pool(at);
  const quotas = await reader.read(undefined, { fresh: true });
  assert.equal(quotas.get("claude")?.usedPercent, 11);
  const line = quotaLine(quotas.get("claude"), "claude");
  assert.match(line, /11% of the weekly limit used.*Anthropic is rate-limiting usage checks; using the reading from/);
  assert.ok(line.includes(new Date(at).toISOString().slice(0, 16).replace("T", " ")));
  const env = makeService({ chat: true, quotas, settings: { ...settings, workerMode: "chat" } });
  const { task } = await env.service.launchTask(brief, 5000);
  assert.equal(task.provider, "claude");
  env.store.update(task.id, { status: "idle" });
  await env.service.followup(task.id, "Check the spacing.");
  assert.match(env.chat!.sends.at(-1)!.text, /Check the spacing/);
  await reader.read();
  assert.deepEqual(calls, [true, false], "one refresh, one cache lookup; the reader's minute cache still applies");
});

test("a 45-minute-old cached reading remains unknown and the refusal names why and when", async () => {
  const at = Date.now() - 45 * MINUTE;
  const { reader, calls } = pool(new Date(at).toISOString());
  const quotas = await reader.read(undefined, { fresh: true });
  assert.equal(quotas.has("claude"), false);
  const env = makeService({ quotas, settings });
  await assert.rejects(env.service.assertSubscriptionRoom("claude"), (error: unknown) => {
    assert.ok(error instanceof TaskError && error.code === "agents_at_limit");
    assert.match(error.message, /Claude: usage unknown.*Anthropic is rate-limiting usage checks; last reading is from .*too old/);
    assert.ok(error.message.includes(new Date(at).toISOString().slice(0, 16).replace("T", " ")));
    return true;
  });
  assert.deepEqual(calls, [true, false]);
});

test("undated, future-dated, failed and exhausted cached readings do not grant subscription room", async () => {
  for (const [at, options] of [[null, {}], [Date.now() + MINUTE, {}], [Date.now(), { cachedStatus: "error" }], [Date.now(), { cachedUsed: 100 }]] as const) {
    const { reader } = pool(at, options);
    const quotas = await reader.read(undefined, { fresh: true });
    if (options.cachedUsed !== 100) assert.equal(quotas.has("claude"), false);
    await assert.rejects(makeService({ quotas, settings }).service.assertSubscriptionRoom("claude"), { code: "agents_at_limit" });
  }
});

test("a real hit-limit flag overrides a recent low cached reading", async () => {
  const { reader } = pool(Date.now() - 10 * MINUTE, { hit: true });
  const quotas = await reader.read(undefined, { fresh: true });
  assert.equal(quotas.get("claude")?.usedPercent, 100);
  assert.ok(quotas.get("claude")!.blockedUntil! > Date.now());
  await assert.rejects(makeService({ quotas, settings }).service.assertSubscriptionRoom("claude"), { code: "agents_at_limit" });
});

test("a successful refresh never triggers a second provider read", async () => {
  const { reader, calls } = pool(Date.now(), { fail: false });
  assert.equal((await reader.read(undefined, { fresh: true })).get("claude")?.usedPercent, 11);
  assert.deepEqual(calls, [true]);
});

test("either-agent work chooses Codex at 10% while Claude is unknown, with no reset hold", () => {
  const quotas: Quotas = new Map([["codex", { provider: "codex", usedPercent: 10, window: "Weekly limit", resetsAt: "2027-01-05T00:00:00Z" }]]);
  assert.deepEqual(nextForNewWork(quotas, settings), { kind: "switch", agent: "codex", wanted: "claude", until: null });
  const fixed = { ...settings, relay: { ...settings.relay, enabled: false } };
  assert.deepEqual(nextForNewWork(quotas, fixed), { kind: "wait", agent: null, wanted: "claude", until: null });
});

test("the minute cache cannot extend fallback trust past 30 minutes", async t => {
  const now = Date.parse("2026-12-01T14:15:00Z");
  t.mock.timers.enable({ apis: ["Date"], now });
  const { reader, calls } = pool(now - 30 * MINUTE + 1000);
  assert.equal((await reader.read(undefined, { fresh: true })).get("claude")?.usedPercent, 11);
  t.mock.timers.tick(1001);
  assert.equal((await reader.read()).has("claude"), false);
  assert.deepEqual(calls, [true, false, false], "expiry uses a cache lookup, never another refresh");
});


test("concurrent callers and readers share one fresh check per account and reuse it for three minutes", async t => {
  const now = Date.parse("2026-12-01T14:15:00Z");
  t.mock.timers.enable({ apis: ["Date"], now });
  let release!: () => void;
  const options = { fail: false, cachedUsed: 11, wait: new Promise<void>(resolve => { release = resolve; }) };
  const { reader, calls, bb } = pool(now, options);
  const otherReader = createQuotaReader(bb as never, { sources: ["account-pool"] });
  const reads = [reader, otherReader, reader].map(value => value.read(undefined, { fresh: true }));
  // Let all callers reach the same pending account check.
  for (let i = 0; i < 10; i++) await Promise.resolve();
  release();
  for (const quotas of await Promise.all(reads)) assert.equal(quotas.get("claude")?.usedPercent, 11);
  assert.deepEqual(calls, [true]);
  options.cachedUsed = 20;
  t.mock.timers.tick(USAGE_REFRESH_INTERVAL_MS - 1);
  assert.equal((await reader.read(undefined, { fresh: true })).get("claude")?.usedPercent, 11);
  assert.deepEqual(calls, [true]);
  t.mock.timers.tick(1);
  assert.equal((await reader.read(undefined, { fresh: true })).get("claude")?.usedPercent, 20);
  assert.deepEqual(calls, [true, true]);
});

test("rate-limited accounts back off for 5, 10, 20, then 30 minutes; success resets the backoff", async t => {
  const now = Date.parse("2026-12-01T14:15:00Z");
  t.mock.timers.enable({ apis: ["Date"], now });
  const options = { fail: true };
  const { reader, calls } = pool(now, options);
  const read = () => reader.read(undefined, { fresh: true });
  const count = () => calls.filter(Boolean).length;
  await read();
  assert.equal(count(), 1);
  for (const delay of [5, 10, 20, 30, 30]) {
    const before = count();
    t.mock.timers.tick(delay * MINUTE - 1);
    await read();
    assert.equal(count(), before, "no forced refresh during backoff");
    t.mock.timers.tick(1);
    await read();
    assert.equal(count(), before + 1);
  }
  options.fail = false;
  t.mock.timers.tick(30 * MINUTE);
  await read();
  const successCount = count();
  t.mock.timers.tick(USAGE_REFRESH_INTERVAL_MS - 1);
  await read();
  assert.equal(count(), successCount);
  options.fail = true;
  t.mock.timers.tick(1);
  await read();
  assert.equal(count(), successCount + 1);
  t.mock.timers.tick(5 * MINUTE);
  await read();
  assert.equal(count(), successCount + 2, "the next failure restarted at five minutes");
});

test("manual Refresh shares the automatic account budget, including rate-limit backoff", async t => {
  const now = Date.parse("2026-12-01T14:15:00Z");
  t.mock.timers.enable({ apis: ["Date"], now });
  const { reader, calls, bb } = pool(now);
  await reader.read(undefined, { fresh: true });
  for (let i = 0; i < 3; i++) {
    const { errors } = await refreshUsage(bb as never, reader);
    assert.match(errors[0]!.message, /rate-limiting usage checks/);
  }
  assert.equal(calls.filter(Boolean).length, 1, "button presses cannot bypass automatic backoff");
});


test("one caller cancelling does not cancel the fresh check shared with another caller", async () => {
  let release!: () => void;
  const wait = new Promise<void>(resolve => { release = resolve; });
  const { reader, calls, signals } = pool(Date.now(), { fail: false, wait });
  const controller = new AbortController();
  const first = reader.read(controller.signal, { fresh: true });
  const second = reader.read(undefined, { fresh: true });
  for (let i = 0; i < 10; i++) await Promise.resolve();
  controller.abort();
  release();
  assert.equal((await second).get("claude")?.usedPercent, 11);
  await first;
  assert.deepEqual(calls, [true]);
  assert.equal(signals[0]?.aborted, false, "the shared fresh RPC has its own deadline");
});
