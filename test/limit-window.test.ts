// Handover and limit notices say which usage window ran out and when it
// resets: a short window (5 hours) leaves the weekly limit alone, so nothing
// says the agent is out; only the weekly limit does.
import assert from "node:assert/strict";
import { test } from "node:test";
import { notificationText } from "../src/format.ts";
import { UNKNOWN_WINDOW, classifyProviderError, classifyWindow, limitAdvice, limitHitText, mergeWindows, readingText, resetClock } from "../src/limit-window.ts";
import { isHarnessLimitNotice } from "../src/limit-notice.ts";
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
  // Structured keys with a suffix still match.
  for (const key of ["five_hour_opus", "five_hour", "5h", "5-hour limit", "Opus 5-hour limit"]) assert.deepEqual([key, classifyWindow(key).kind, classifyWindow(key).label], [key, "short", "5-hour"]);
  for (const key of ["seven_day", "seven_day_opus", "7-day limit", "Opus weekly limit", "Weekly limit"]) assert.deepEqual([key, classifyWindow(key).kind], [key, "weekly"]);
  // "session" is Claude's 5-hour window, as a structured label.
  assert.deepEqual([classifyWindow("Current session").kind, classifyWindow("Current session").label], ["short", "5-hour"]);
  assert.equal(classifyWindow("Daily limit").label, "daily");
  assert.equal(classifyWindow("5-hour and weekly limits").kind, "weekly", "the weekly one keeps the agent out longest");
  assert.equal(classifyWindow("Usage limit").kind, "unknown");
  assert.equal(classifyWindow(null).kind, "unknown");
});

test("the provider's error text names a window only outright, and ranks below structured data", () => {
  assert.deepEqual(classifyProviderError("Claude 5-hour limit reached, resets at 5pm"), { kind: "short", label: "5-hour", resetsAt: null, inferred: true });
  assert.equal(classifyProviderError("You've reached your weekly limit").kind, "weekly");
  assert.equal(classifyProviderError("five-hour usage limit").label, "5-hour");
  for (const text of [
    "You've hit your usage limit.",
    "You've hit your usage limit. Try again in 2 days 3 hours 12 minutes.",
    "Your session ended: usage limit reached",
    "I moved the session cookie handling into middleware.",
    "Wrote the weekly digest job.",
    "Cache TTL set to 24h.",
    null,
  ]) assert.equal(classifyProviderError(text).kind, "unknown", String(text));
  const structured = { kind: "weekly" as const, label: null, resetsAt: 99 };
  const inferred = classifyProviderError("5-hour limit reached");
  assert.deepEqual(mergeWindows(inferred, structured), structured, "structured wins whatever the order");
  assert.deepEqual(mergeWindows(structured, inferred), structured);
  assert.equal(mergeWindows(inferred, UNKNOWN_WINDOW).kind, "short");
  assert.equal(mergeWindows(UNKNOWN_WINDOW, inferred).kind, "short");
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
  // Claude first: another Claude account before the Codex fallback.
  const claudeWeekly = limitAdvice("claude", classifyWindow("Weekly limit"));
  assert.match(claudeWeekly, /weekly limit ran out, so Claude can't take new tasks on this account until it resets\. Switch to another Claude account first \(`boat ai accounts claude-subscription`, then `boat ai switch claude-subscription <account>`\); use Codex only if no Claude account has room\./);
  assert.doesNotMatch(claudeWeekly, /Consider sending/);
  assert.match(limitAdvice("codex", classifyWindow("Weekly limit")), /Its weekly limit ran out, so Codex can't take new tasks until it resets\. Consider sending new dispatches to Claude until then\./);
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
  assert.equal(limitWindowFromTurnFailure(failure([{ status: "blocked", resetsAtMs: at, label: null, providerKey: "five_hour_opus" }]), now).label, "5-hour");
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
  // Error text only fills in a window bb didn't name, and never replaces one it did.
  await tracker.record("codex", now + 8 * HOUR, limitWindowFromErrorText("Codex weekly limit reached"));
  assert.deepEqual((await tracker.windows(now)).codex, short);
  await tracker.record("claude", now + 20 * HOUR, limitWindowFromErrorText("Claude weekly limit reached"));
  assert.equal((await tracker.windows(now)).claude?.inferred, true);
  await tracker.record("claude", now + 20 * HOUR, short);
  assert.deepEqual((await tracker.windows(now)).claude, short);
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
    assert.match(text, /Its weekly limit ran out, so Claude can't take new tasks on this account until it resets\. Switch to another Claude account first \(`boat ai accounts claude-subscription`, then `boat ai switch claude-subscription <account>`\); use Codex only if no Claude account has room\./);
    assert.doesNotMatch(text, /Consider sending/);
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
    ["Claude weekly limit reached", /^Claude reached its weekly limit; continued on Codex/, /Switch to another Claude account first/],
    ["Claude usage limit reached", /^Claude hit a usage limit \(window unknown\); continued on Codex/, /Check `bb boat relay status`/],
  ] as const) {
    const env = makeService({ chat: true });
    const { task } = await env.service.launchTask({ ...brief, tier: "review", role: "custom", title: "Audit" }, 5_000);
    await env.service.sweep();
    env.chat.finish(task.threadId!, "", "error");
    await env.service.syncChatThread(task.threadId!, { kind: "failed", error });
    const text = env.store.events(task.id, 30).filter((event) => event.kind === "failover").at(-1)!.text;
    assert.match(text, expected);
    assert.match(text, advice);
    assert.match(text, /in @thread:/);
    // The [boat] notice to the orchestrator says the same.
    env.chat.finish(env.chat.spawns.at(-1)!.threadId, REPORT);
    await env.service.sweep();
    const notice = notificationText([env.store.get(task.id)!], (id) => env.store.events(id, 30));
    assert.match(notice, new RegExp(`\\nHanded over: ${expected.source.replace(/^\^/, "")}`));
    assert.match(notice, advice);
    assert.doesNotMatch(notice, new RegExp(error.slice(0, 20)));
  }
});

// The agent's own answer says "session", "weekly" and "24h" about other things; it never names the window.
const ANSWERS = [
  "I moved the session cookie handling into middleware.",
  "Wrote the weekly digest job.",
  "Cache TTL set to 24h.",
  "Retries back off for 5 hours, then give up.",
];

test("a headless turn's answer never names the window", async () => {
  for (const answer of ANSWERS) {
    const env = makeService();
    const { task } = await env.service.launchTask(brief, 5_000);
    env.boat.finish(task.conversationId!, answer, "failed", "Claude usage limit reached");
    await env.service.sweep();
    const text = env.store.events(task.id, 30).filter((event) => event.kind === "failover").at(-1)!.text;
    assert.match(text, /^Claude hit a usage limit \(window unknown\); continued on Codex/, answer);
    assert.doesNotMatch(text, /isn't affected|weekly limit ran out/, answer);
  }
});

test("a provider error that only gives a countdown leaves the window unknown", async () => {
  const env = makeService();
  const { task } = await env.service.launchTask({ ...brief, provider: "codex" }, 5_000);
  env.boat.finish(task.conversationId!, "", "failed", "You've hit your usage limit. Try again in 2 days 3 hours 12 minutes.");
  await env.service.sweep();
  const text = env.store.events(task.id, 30).filter((event) => event.kind === "failover").at(-1)!.text;
  assert.match(text, /^Codex hit a usage limit \(window unknown\); continued on Claude/);
  assert.doesNotMatch(text, /3-hour|isn't affected/);
});

test("a structured window outranks the provider's error text", async () => {
  const quotas = meter();
  const env = makeService({ quotas });
  const { task } = await env.service.launchTask(brief, 5_000);
  quotas.set("claude", claudeAt("weekly", 100).quota);
  env.boat.finish(task.conversationId!, "", "failed", "Claude 5-hour limit reached");
  await env.service.sweep();
  assert.match(env.store.events(task.id, 30).filter((event) => event.kind === "failover").at(-1)!.text, /^Claude reached its weekly limit \(resets /);
});

test("a chat's answer never names the window either", async () => {
  for (const answer of ANSWERS) {
    const env = makeService({ chat: true });
    const { task } = await env.service.launchTask({ ...brief, tier: "review", role: "custom", title: "Audit" }, 5_000);
    await env.service.sweep();
    env.chat.finish(task.threadId!, answer, "error");
    await env.service.syncChatThread(task.threadId!, { kind: "failed", error: "Claude usage limit reached" });
    const text = env.store.events(task.id, 30).filter((event) => event.kind === "failover").at(-1)!.text;
    assert.match(text, /^Claude hit a usage limit \(window unknown\); continued on Codex/, answer);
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

/** An answer without a report is looked at twice, 30 seconds apart: sweep, then sweep again later. */
async function settled(env: ReturnType<typeof makeService>) {
  await env.service.sweep();
  const now = Date.now;
  Date.now = () => now() + 31_000;
  try {
    await env.service.sweep();
  } finally {
    Date.now = now;
  }
}

// Every harness notice format the tests and fixtures contain, with leading or trailing whitespace and reset suffixes.
const NOTICES = [
  "You've hit your limit · resets 6pm",
  "  You've hit your session limit ∙ resets 6pm  ",
  "You've hit your weekly limit · resets Dec 16, 3am (UTC)",
  "5-hour limit reached ∙ resets 6pm\n",
  "Claude AI usage limit reached|1765000000",
  "Claude AI usage limit reached|1794441600",
  "Claude usage limit reached, resets at 5pm",
  "Codex usage limit reached, resets at 6pm",
  "Codex usage limit reached",
  "Claude weekly limit reached",
  "Claude 5-hour limit reached, resets at 5pm",
  "You've hit your usage limit. Try again in 2 days 3 hours 12 minutes.",
  "You've hit your usage limit. Try again at 8pm.",
  "You've hit your usage limit.",
  "You've hit your limit.",
  "You're out of extra usage. Your spend limit was reached.",
  "Usage limit reached; waiting for reset",
  "Usage limit reached. Wait for reset.",
  "Your limit will reset at 5pm",
  "You have hit your 5-hour limit — try again in 2 hours.",
  "Session limit reached - resets 6pm (Europe/Berlin)",
  "out of credits",
  // A curly apostrophe, as the harness prints it.
  "You’ve hit your limit · resets 6pm",
  "You’re out of extra usage.",
  // The Codex CLI's full wording.
  "You've hit your usage limit. Upgrade to Pro (https://chatgpt.com/explore/pro), visit https://chatgpt.com/codex/settings/usage to purchase more credits or try again later.",
  "You've hit your usage limit. Upgrade to Pro (https://chatgpt.com/explore/pro), visit https://chatgpt.com/codex/settings/usage to purchase more credits or try again in 2 hours 3 minutes.",
  "You've hit your usage limit. Upgrade to Plus to continue using Codex (https://openai.com/chatgpt/pricing), or try again later.",
  "You've hit your usage limit. Visit https://chatgpt.com/codex/settings/usage to purchase more credits or try again later.",
  // Model-only limits, and zones with an offset.
  "Opus weekly limit reached ∙ resets Dec 18, 9am (UTC+2)",
  "Sonnet weekly limit reached ∙ resets 6pm (GMT+1)",
  "You've hit your Opus limit · resets 6pm (UTC-5)",
  // Claude Code's /upgrade hint on the next line.
  "5-hour limit reached ∙ resets 3pm (Europe/Berlin)\n/upgrade to increase your usage limit.",
  "You've hit your limit · resets 6pm\n/upgrade",
];

// Ordinary answers that mention a limit, at the start or anywhere.
const NOT_NOTICES = [
  "Weekly limit reached banner now shows on the billing page.",
  "Weekly limit reached. Fixed.",
  "Session limit reached messages are now logged.",
  "Added a 'Usage limit reached' banner to the billing page.",
  "Now shows when users hit your limit on the free plan.",
  "Added a 'Weekly limit reached' banner to the billing page.",
  "Added a 'Session limit reached' banner to the billing page.",
  "Added a '5-hour limit reached' banner to the billing page.",
  "Added a weekly limit setting.",
  "Moved the session limit check into middleware.",
  "Documented the 5-hour limit in the README.",
  "You've hit your limit · resets 6pm. Fixed the bug.",
  "Usage limit reached, so I stopped.",
  "Try again in 2 hours.",
  "Opus weekly limit reached banner now shows on the billing page.",
  "Run /upgrade to raise the limit.",
  "You've hit your usage limit. Visit the settings page to fix it.",
  "You've hit your limit · resets 6pm (UTC+2). Fixed the bug.",
];

test("only a whole answer that is a harness limit notice counts as one", () => {
  for (const notice of NOTICES) assert.equal(isHarnessLimitNotice(notice), true, JSON.stringify(notice));
  for (const answer of NOT_NOTICES) assert.equal(isHarnessLimitNotice(answer), false, answer);
  assert.equal(isHarnessLimitNotice(""), false);
  assert.equal(isHarnessLimitNotice(`You've hit your limit · resets 6pm ${"and ".repeat(100)}`), false, "too long for a notice");
});

test("headless: a notice as the whole answer hands over; an answer that mentions a limit doesn't", async () => {
  for (const [answer, handover] of [...NOTICES.map((text) => [text, true] as const), ...NOT_NOTICES.map((text) => [text, false] as const)]) {
    for (const status of ["finished", "failed"] as const) {
      const env = makeService();
      const { task } = await env.service.launchTask(brief, 5_000);
      // A failed turn without an error text: only the answer can say it was a limit.
      env.boat.finish(task.conversationId!, answer, status);
      await settled(env);
      assert.equal(env.store.get(task.id)!.provider, handover ? "codex" : "claude", `${status}: ${JSON.stringify(answer)}`);
      if (!handover) assert.equal(env.store.events(task.id, 30).some((event) => event.kind === "failover"), false, answer);
    }
  }
});

test("chat: a notice as the whole answer hands over; an answer that mentions a limit doesn't", async () => {
  for (const [answer, handover] of [...NOTICES.map((text) => [text, true] as const), ...NOT_NOTICES.map((text) => [text, false] as const)]) {
    const env = makeService({ chat: true });
    const { task } = await env.service.launchTask({ ...brief, tier: "review", role: "custom", title: "Audit" }, 5_000);
    await env.service.sweep();
    env.chat.finish(task.threadId!, answer, "error");
    await env.service.sweep();
    assert.equal(env.store.get(task.id)!.provider, handover ? "codex" : "claude", JSON.stringify(answer));
    if (!handover) {
      assert.equal(env.store.events(task.id, 30).some((event) => event.kind === "failover"), false, answer);
      assert.equal(env.store.get(task.id)!.status, "failed", "it stops with its error instead");
    }
  }
});

test("a notice's window counts when bb's error text is generic or empty", async () => {
  // Headless: a failed turn whose error only says "usage limit reached".
  const env = makeService();
  const { task } = await env.service.launchTask(brief, 5_000);
  env.boat.finish(task.conversationId!, "5-hour limit reached ∙ resets 6pm", "failed", "Claude usage limit reached");
  await settled(env);
  assert.match(env.store.events(task.id, 30).filter((event) => event.kind === "failover").at(-1)!.text, /^Claude reached its 5-hour limit; continued on Codex/);
  // Chat: bb's error is generic, the chat's answer is a model-only weekly notice.
  const chat = makeService({ chat: true });
  const { task: chatTask } = await chat.service.launchTask({ ...brief, tier: "review", role: "custom", title: "Audit" }, 5_000);
  await chat.service.sweep();
  chat.chat.finish(chatTask.threadId!, "Opus weekly limit reached ∙ resets Dec 18, 9am (UTC+2)", "error");
  await chat.service.syncChatThread(chatTask.threadId!, { kind: "failed", error: "Claude usage limit reached" });
  assert.match(chat.store.events(chatTask.id, 30).filter((event) => event.kind === "failover").at(-1)!.text, /^Claude reached its weekly limit; continued on Codex/);
});

test("chat: a notice that names its window gives the handover that window", async () => {
  const env = makeService({ chat: true });
  const { task } = await env.service.launchTask({ ...brief, tier: "review", role: "custom", title: "Audit" }, 5_000);
  await env.service.sweep();
  env.chat.finish(task.threadId!, "Claude 5-hour limit reached, resets at 5pm", "error");
  await env.service.sweep();
  assert.match(env.store.events(task.id, 30).filter((event) => event.kind === "failover").at(-1)!.text, /^Claude reached its 5-hour limit; continued on Codex/);
});

test("a harness limit notice that is the turn's whole answer hands the task over, with its window when it names one", async () => {
  for (const [answer, expected] of [
    ["You've hit your session limit", /^Claude hit a usage limit \(window unknown\); continued on Codex/],
    ["You've hit your weekly limit", /^Claude reached its weekly limit; continued on Codex/],
    ["5-hour limit reached", /^Claude reached its 5-hour limit; continued on Codex/],
    ["Claude weekly limit reached", /^Claude reached its weekly limit; continued on Codex/],
    ["You've hit your usage limit", /^Claude hit a usage limit \(window unknown\); continued on Codex/],
  ] as const) {
    const env = makeService();
    const { task } = await env.service.launchTask(brief, 5_000);
    env.boat.finish(task.conversationId!, answer);
    await settled(env);
    assert.equal(env.store.get(task.id)!.provider, "codex", answer);
    const text = env.store.events(task.id, 30).filter((event) => event.kind === "failover").at(-1)!.text;
    assert.match(text, expected, answer);
  }
});

