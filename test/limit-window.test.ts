// Handover and limit notices say which usage window ran out and when it
// resets: a short window (5 hours) leaves the weekly limit alone, so nothing
// says the agent is out; only the weekly limit does.
import assert from "node:assert/strict";
import { test } from "node:test";
import { notificationText } from "../src/format.ts";
import { classifyWindow, limitAdvice, limitHitText, readingText, resetClock } from "../src/limit-window.ts";
import { createLimitTracker, limitWindowFromErrorText, limitWindowFromTurnFailure } from "../src/limits.ts";
import { applyLimitFlags, quotaLine, type AgentQuota, type Quotas } from "../src/quota.ts";
import { TaskError } from "../src/service.ts";
import type { Provider } from "../src/store.ts";
import { makeService } from "./fakes.ts";

const REPORT = "Done.\n=== REPORT ===\nSTATUS: done\nPR: https://github.com/acme/web/pull/12\n=== END REPORT ===";
const HOUR = 3_600_000;
const brief = { title: "Add dark mode", role: "implement" as const, brief: "Do it.", repo: "acme/web", orchestratorThreadId: "thr_orch" };

type Case = "short" | "weekly" | "unknown";

/** Claude's usage as the Account Pooler reports it for each case (unknown: no window named). */
function claudeAt(kind: Case, usedPercent: number): { quota: AgentQuota; resetsAt: number | null; reset: string | null } {
  const resetsAt = kind === "short" ? Date.now() + 3 * HOUR : kind === "weekly" ? Date.now() + 3 * 24 * HOUR : null;
  const window = kind === "short" ? "5-hour limit" : kind === "weekly" ? "Weekly limit" : "Usage limit";
  return {
    quota: { provider: "claude", usedPercent, resetsAt: resetsAt === null ? null : new Date(resetsAt).toISOString(), window },
    resetsAt,
    reset: resetsAt === null ? null : resetClock(resetsAt),
  };
}

function meter(): Quotas {
  return new Map<Provider, AgentQuota>();
}

test("a window's name comes from the provider's label or error text", () => {
  assert.equal(classifyWindow("5-hour limit").kind, "short");
  assert.equal(classifyWindow("5-hour limit").label, "5-hour");
  assert.equal(classifyWindow("five_hour").kind, "short");
  assert.equal(classifyWindow("Your session limit was reached").kind, "short");
  assert.equal(classifyWindow("Weekly limit").kind, "weekly");
  assert.equal(classifyWindow("seven_day_opus").kind, "weekly");
  assert.equal(classifyWindow("5-hour and weekly limits").kind, "weekly", "the weekly one keeps the agent out longest");
  assert.equal(classifyWindow("Usage limit").kind, "unknown");
  assert.equal(classifyWindow("You've hit your usage limit.").kind, "unknown");
  assert.equal(classifyWindow(null).kind, "unknown");
});

test("the wording per window, with and without a reset time", () => {
  const at = Date.UTC(2026, 11, 15, 18, 40);
  const now = Date.UTC(2026, 11, 15, 15, 0);
  assert.equal(limitHitText("codex", { kind: "short", label: "5-hour", resetsAt: at }, now), "Codex reached its 5-hour limit (resets 18:40 UTC)");
  assert.equal(limitHitText("codex", { kind: "weekly", label: null, resetsAt: Date.UTC(2026, 11, 18, 9, 5) }, now), "Codex reached its weekly limit (resets Fri 18 Dec 09:05 UTC)");
  assert.equal(limitHitText("codex", { kind: "short", label: "5-hour", resetsAt: null }, now), "Codex reached its 5-hour limit");
  assert.equal(limitHitText("codex", { kind: "unknown", label: null, resetsAt: null }, now), "Codex hit a usage limit (window unknown)");
  assert.equal(limitHitText("claude", { kind: "unknown", label: null, resetsAt: at }, now), "Claude hit a usage limit (window unknown, resets 18:40 UTC)");
  // A reset that has passed isn't shown.
  assert.equal(limitHitText("codex", { kind: "short", label: "5-hour", resetsAt: now - 1 }, now), "Codex reached its 5-hour limit");
  assert.equal(readingText("claude", { usedPercent: 96.4, resetsAt: new Date(at).toISOString(), window: "5-hour limit" }, now), "Claude is at 96% of its 5-hour limit (resets 18:40 UTC)");
  assert.equal(readingText("claude", { usedPercent: 96, resetsAt: null, window: "Usage limit" }, now), "Claude is at 96% of a usage limit (window unknown)");
});

test("advice: a short window never moves work; only the weekly limit points to the other agent", () => {
  const short = limitAdvice("codex", classifyWindow("5-hour limit"));
  assert.equal(short, "Its weekly limit isn't affected, so new tasks can still use Codex after the reset.");
  assert.doesNotMatch(short, /Consider sending/);
  const unknown = limitAdvice("codex", classifyWindow(null));
  assert.doesNotMatch(unknown, /Consider sending/);
  assert.match(unknown, /before treating Codex as out/);
  assert.match(limitAdvice("claude", classifyWindow("Weekly limit")), /weekly limit ran out, so Claude can't take new tasks until it resets\. Consider sending new dispatches to Codex until then\./);
});

test("bb's failed turn names the blocked window and its reset", () => {
  const now = Date.UTC(2026, 11, 15, 15, 0);
  const at = Date.UTC(2026, 11, 15, 18, 40);
  const failure = (windows: { status: string; resetsAtMs: number | null; label: string | null; providerKey?: string | null }[]) => ({
    errorInfo: { category: "rate-limit" },
    rateLimits: { kind: "subscription-window", status: "blocked", providerId: "codex", windows },
  });
  assert.deepEqual(limitWindowFromTurnFailure(failure([{ status: "blocked", resetsAtMs: at, label: "5-hour limit" }, { status: "allowed", resetsAtMs: at + 99 * HOUR, label: "Weekly limit" }]), now), { kind: "short", label: "5-hour", resetsAt: at });
  const week = at + 70 * HOUR;
  assert.deepEqual(limitWindowFromTurnFailure(failure([{ status: "blocked", resetsAtMs: at, label: "5-hour limit" }, { status: "blocked", resetsAtMs: week, label: null, providerKey: "seven_day" }]), now), { kind: "weekly", label: null, resetsAt: week });
  // A blocked window that names nothing stays unknown, with its reset.
  assert.deepEqual(limitWindowFromTurnFailure(failure([{ status: "blocked", resetsAtMs: at, label: null }]), now), { kind: "unknown", label: null, resetsAt: at });
  assert.equal(limitWindowFromTurnFailure({ errorInfo: { category: "billing" }, rateLimits: null }, now).kind, "unknown");
  assert.equal(limitWindowFromErrorText("Codex 5-hour limit reached").kind, "short");
  assert.equal(limitWindowFromErrorText("You've hit your usage limit").kind, "unknown");
});

test("the tracker keeps which window ran out, and shows it only while the limit lasts", async () => {
  const kv = new Map<string, unknown>();
  const store = { get: async (key: string) => (kv.get(key) as never) ?? null, set: async (key: string, value: unknown) => void kv.set(key, value) };
  const tracker = createLimitTracker(store);
  const now = Date.now();
  const short = { kind: "short" as const, label: "5-hour", resetsAt: now + 2 * HOUR };
  await tracker.record("codex", now + 2 * HOUR, short);
  // A later estimate that names nothing (a thread error) keeps what bb said.
  await tracker.record("codex", now + 5 * HOUR);
  assert.deepEqual(await tracker.windows(now), { codex: short });
  // Another window named for the same mark is only taken when none was.
  await tracker.record("codex", now + 5 * HOUR, { kind: "weekly", label: null, resetsAt: null });
  assert.deepEqual(await tracker.windows(now), { codex: short });
  assert.deepEqual(await createLimitTracker(store).windows(now), { codex: short }, "survives a restart");
  assert.deepEqual(await tracker.windows(now + 6 * HOUR), {}, "gone with the limit");
  // A new limit after the old one lifted doesn't inherit its window.
  await tracker.record("claude", now - HOUR, short);
  await tracker.record("claude", now + 9 * HOUR);
  assert.equal((await tracker.windows(now)).claude, undefined);
  // A mark without a window first, then the name arrives for the same mark.
  await tracker.record("claude", now + 12 * HOUR, short);
  assert.deepEqual((await tracker.windows(now)).claude, short);
});

test("a recorded limit hit says its window; the relay's lines say it too", () => {
  const now = Date.now();
  const short = { kind: "short" as const, label: "5-hour", resetsAt: now + 2 * HOUR };
  const flagged = applyLimitFlags(meter(), { codex: now + 5 * HOUR }, { codex: short });
  assert.equal(quotaLine(flagged.get("codex"), "codex", now), `Codex reached its 5-hour limit (resets ${resetClock(short.resetsAt, now)})`);
  // The estimated "until" is never shown as a reset.
  const unnamed = applyLimitFlags(meter(), { codex: now + 5 * HOUR });
  assert.equal(quotaLine(unnamed.get("codex"), "codex", now), "Codex hit a usage limit (window unknown)");
  // A usage reading already at its limit lends its label and reset.
  const reading = new Map<Provider, AgentQuota>([["claude", claudeAt("weekly", 100).quota]]);
  const merged = applyLimitFlags(reading, { claude: now + HOUR });
  assert.match(quotaLine(merged.get("claude"), "claude", now), /^Claude reached its weekly limit \(resets /);
});

/** One headless task on Claude that hits a limit: the history entry and the [boat] notice. */
async function headlessHandover(kind: Case) {
  const quotas = meter();
  const env = makeService({ quotas });
  const { task } = await env.service.launchTask(brief, 5_000);
  assert.equal(task.provider, "claude");
  const claude = claudeAt(kind, 100);
  if (kind !== "unknown") quotas.set("claude", claude.quota);
  env.boat.finish(task.conversationId!, "", "failed", "Claude usage limit reached");
  await env.service.sweep();
  assert.equal(env.store.get(task.id)!.provider, "codex");
  env.boat.finish(task.conversationId!, REPORT);
  await env.service.sweep();
  const entry = env.store.events(task.id, 30).filter((event) => event.kind === "failover").at(-1)!.text;
  const notice = notificationText([env.store.get(task.id)!], (id) => env.store.events(id, 30));
  return { entry, notice, reset: claude.reset };
}

test("short window: the history entry and the [boat] notice say 5-hour, its reset and that the weekly limit is fine", async () => {
  const { entry, notice, reset } = await headlessHandover("short");
  for (const text of [entry, notice]) {
    assert.match(text, new RegExp(`Claude reached its 5-hour limit \\(resets ${reset}\\); continued on Codex`));
    assert.match(text, /Its weekly limit isn't affected, so new tasks can still use Claude after the reset\./);
    assert.doesNotMatch(text, /Consider sending|hit a usage limit/);
  }
  assert.match(notice, /\nHanded over: Claude reached its 5-hour limit/);
  assert.doesNotMatch(notice, /Claude usage limit reached/, "the provider's error text stays in the history only");
});

test("weekly limit: the entry and the notice say weekly and point new dispatches to the other agent", async () => {
  const { entry, notice, reset } = await headlessHandover("weekly");
  for (const text of [entry, notice]) {
    assert.match(text, new RegExp(`Claude reached its weekly limit \\(resets ${reset}\\); continued on Codex`));
    assert.match(text, /Its weekly limit ran out, so Claude can't take new tasks until it resets\. Consider sending new dispatches to Codex until then\./);
  }
});

test("unknown window: the entry and the notice say so plainly and don't call the agent out", async () => {
  const { entry, notice } = await headlessHandover("unknown");
  for (const text of [entry, notice]) {
    assert.match(text, /Claude hit a usage limit \(window unknown\); continued on Codex/);
    assert.doesNotMatch(text, /Consider sending|isn't affected|ran out/);
  }
});

test("the window in the provider's own error text counts when no usage reading has it", async () => {
  const env = makeService();
  const { task } = await env.service.launchTask(brief, 5_000);
  env.boat.finish(task.conversationId!, "", "failed", "Claude weekly limit reached");
  await env.service.sweep();
  assert.match(env.store.events(task.id, 30).filter((event) => event.kind === "failover").at(-1)!.text, /^Claude reached its weekly limit; continued on Codex/);
});

test("a chat that hits a limit: the history entry names the window too", async () => {
  for (const [error, expected, advice] of [
    ["Claude 5-hour limit reached, resets at 5pm", /^Claude reached its 5-hour limit; continued on Codex/, /Its weekly limit isn't affected/],
    ["Claude weekly limit reached", /^Claude reached its weekly limit; continued on Codex/, /Consider sending new dispatches to Codex until then/],
    ["Claude usage limit reached", /^Claude hit a usage limit \(window unknown\); continued on Codex/, /Check `bb boat relay status`/],
  ] as const) {
    const env = makeService({ chat: true });
    const { task } = await env.service.launchTask({ ...brief, tier: "review", role: "custom", title: "Audit" }, 5_000);
    await env.service.sweep();
    env.chat.finish(task.threadId!, error, "error");
    await env.service.sweep();
    const text = env.store.events(task.id, 30).filter((event) => event.kind === "failover").at(-1)!.text;
    assert.match(text, expected);
    assert.match(text, advice);
    assert.match(text, /in @thread:/);
  }
});

/** A new dispatch with only Claude set up, at its limit. */
async function dispatchError(kind: Case, agents: "claude" | "both" = "claude") {
  const quotas = meter();
  quotas.set("claude", claudeAt(kind, 97).quota);
  if (agents === "both") quotas.set("codex", { provider: "codex", usedPercent: 98, resetsAt: null, window: "Weekly limit" });
  const env = makeService({ quotas, settings: { agents } });
  const error = await env.service.launchTask(brief, 5_000).then(
    () => null,
    (caught: unknown) => caught,
  );
  assert.ok(error instanceof TaskError && error.code === "agents_at_limit", String(error));
  return { message: error.message, hint: error.hint ?? "", reset: claudeAt(kind, 97).reset };
}

test("agents_at_limit names the window: a 5-hour limit with its reset time", async () => {
  const { message, reset } = await dispatchError("short");
  assert.equal(message.replace(/\(resets [^)]*\)/, "(resets X)"), "Claude is at 97% of its 5-hour limit (resets X).");
  assert.match(message, /\(resets \d\d:\d\d UTC\)/);
  assert.ok(reset !== null && message.includes(`resets ${reset}`));
});

test("agents_at_limit names the window: the weekly limit", async () => {
  const { message } = await dispatchError("weekly");
  assert.match(message, /^Claude is at 97% of its weekly limit \(resets [A-Z][a-z]{2} \d+ [A-Z][a-z]{2} \d\d:\d\d UTC\)\.$/);
});

test("agents_at_limit with an unknown window says so", async () => {
  const { message } = await dispatchError("unknown");
  assert.equal(message, "Claude is at 97% of a usage limit (window unknown).");
});

test("with both agents full the error names each one's window", async () => {
  const { message, hint } = await dispatchError("short", "both");
  assert.match(message, /^Claude is at 97% of its 5-hour limit \(resets \d\d:\d\d UTC\); Codex is at 98% of its weekly limit\.$/);
  assert.doesNotMatch(`${message}\n${hint}`, /Consider sending/);
});

test("a start that waits at a short window says it waits for the reset, not that the agent is out", async () => {
  const quotas = meter();
  quotas.set("claude", claudeAt("short", 99).quota);
  const env = makeService({ quotas, settings: { relay: { enabled: true, preferred: "claude", switchAtPercent: 90, switchBackBelowPercent: 50, quietMinutes: 10, paidClaudeFallback: true } } });
  const error = await env.service.assertSubscriptionRoom("claude").then(
    () => null,
    (caught: unknown) => caught,
  );
  assert.ok(error instanceof TaskError && error.code === "agents_at_limit", String(error));
  assert.match(error.message, /^Claude is at 99% of its 5-hour limit \(resets \d\d:\d\d UTC\)\. This work will wait for the reset\.$/);
});
