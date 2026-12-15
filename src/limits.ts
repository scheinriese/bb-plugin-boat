// Agents that hit a usage limit, learned from bb's failure events. A limit is
// account-wide: once any chat on Claude (or Codex) fails on one, that agent
// counts as full until the window resets, whatever the usage readings say.
// This is what keeps the relay from moving work onto an agent that's out,
// even when no usage source knows that agent.
import { classifyProviderError, classifyWindow, type LimitWindow } from "./limit-window.ts";
import type { Provider } from "./store.ts";

/** Without a reset time, a limit is assumed to last this long (a session window). */
export const DEFAULT_LIMIT_MS = 5 * 60 * 60_000;

/** A failed turn's text that means a subscription limit (not a passing overload, which bb retries). */
export const USAGE_LIMIT_TEXT =
  /usage limit|limit reached|hit your (usage )?limit|limit will reset|out of (extra )?usage|out of credits|(weekly|5-hour|session) limit/i;

export const PROVIDER_OF_ID: Record<string, Provider> = { "claude-code": "claude", codex: "codex" };

export type LimitFlags = Partial<Record<Provider, number>>;

/** Which window each flagged limit ran out (an agent without an entry: not said). */
export type LimitWindows = Partial<Record<Provider, LimitWindow>>;

interface KvStore {
  get<T>(key: string): Promise<T | undefined | null>;
  set(key: string, value: unknown): Promise<void>;
}

const KEY = "relay:limited";
const WINDOWS_KEY = "relay:limited-windows";

export interface LimitTracker {
  /** Agents marked as at their limit, with when that ends (epoch ms). */
  active(now?: number): Promise<LimitFlags>;
  /** The window each live limit ran out, where the provider said. */
  windows(now?: number): Promise<LimitWindows>;
  /** Mark an agent as limited until a time (keeps the later of two marks) and which window ran out. */
  record(provider: Provider, until: number, window?: LimitWindow): Promise<void>;
}

export function createLimitTracker(kv: KvStore): LimitTracker {
  let cache: LimitFlags | null = null;
  let windowCache: LimitWindows | null = null;
  async function load(): Promise<LimitFlags> {
    if (cache === null) cache = ((await kv.get<LimitFlags>(KEY).catch(() => null)) ?? {}) as LimitFlags;
    return cache;
  }
  async function loadWindows(): Promise<LimitWindows> {
    if (windowCache === null) windowCache = ((await kv.get<LimitWindows>(WINDOWS_KEY).catch(() => null)) ?? {}) as LimitWindows;
    return windowCache;
  }
  return {
    async active(now = Date.now()) {
      const flags = await load();
      const live: LimitFlags = {};
      for (const [provider, until] of Object.entries(flags) as [Provider, number][]) if (until > now) live[provider] = until;
      return live;
    },
    async windows(now = Date.now()) {
      const flags = await load();
      const windows = await loadWindows();
      const live: LimitWindows = {};
      for (const [provider, window] of Object.entries(windows) as [Provider, LimitWindow][]) if ((flags[provider] ?? 0) > now) live[provider] = window;
      return live;
    },
    async record(provider, until, window) {
      const flags = { ...(await load()) };
      const windows = { ...(await loadWindows()) };
      const later = (flags[provider] ?? 0) < until;
      // What the earlier, still-live mark said (an expired one says nothing).
      const held = (flags[provider] ?? 0) > Date.now() ? windows[provider] : undefined;
      const power = (value: LimitWindow | undefined) => (value === undefined || value.kind === "unknown" ? 0 : value.inferred ? 1 : 2);
      // A structured window beats one read from error text. A later mark of the same strength is the newer
      // failure's; the same mark again only adds a window nobody named yet; a later mark that names none keeps what was said.
      const better = power(window) > power(held) || (later && power(window) > 0 && power(window) === power(held));
      if (!later && !better) return;
      const next = better ? window : held;
      if (later) {
        flags[provider] = until;
        cache = flags;
        await kv.set(KEY, flags).catch(() => undefined);
      }
      if (next !== held || (later && next === undefined)) {
        if (next === undefined) delete windows[provider];
        else windows[provider] = next;
        windowCache = windows;
        await kv.set(WINDOWS_KEY, windows).catch(() => undefined);
      }
    },
  };
}

/** The parts of bb's turn.failed event the tracker reads. */
export interface TurnFailure {
  errorInfo?: { category?: string | null } | null;
  rateLimits?: {
    kind?: string | null;
    status?: string | null;
    reachedReason?: string | null;
    providerId?: string | null;
    windows?: { status?: string | null; resetsAtMs?: number | null; label?: string | null; providerKey?: string | null }[] | null;
  } | null;
}

/**
 * When a failed turn was a subscription limit, the time it lifts (epoch ms);
 * null when the failure was something else (an overload, a disconnect).
 */
export function limitFromTurnFailure(event: TurnFailure, now = Date.now()): number | null {
  const limits = event.rateLimits ?? null;
  const blocked =
    limits !== null &&
    limits.status === "blocked" &&
    (limits.kind === "subscription-window" || limits.kind === "credits" || limits.kind === "spend-control");
  const billing = event.errorInfo?.category === "billing";
  if (!blocked && !billing) return null;
  const resets = (limits?.windows ?? [])
    .filter((window) => window.status === "blocked" && typeof window.resetsAtMs === "number" && window.resetsAtMs > now)
    .map((window) => window.resetsAtMs as number);
  return resets.length > 0 ? Math.max(...resets) : now + DEFAULT_LIMIT_MS;
}

/**
 * Which window a failed turn ran out, from the blocked window the provider
 * names (the one that resets last, which is the one that decides when the agent
 * is back), else from the error text. A window it doesn't name stays unknown.
 */
export function limitWindowFromTurnFailure(event: TurnFailure, now = Date.now()): LimitWindow {
  const blocked = (event.rateLimits?.windows ?? []).filter((window) => window.status === "blocked");
  const timed = blocked
    .filter((window) => typeof window.resetsAtMs === "number" && window.resetsAtMs > now)
    .sort((a, b) => (b.resetsAtMs as number) - (a.resetsAtMs as number));
  const chosen = timed[0] ?? blocked[0];
  const reached = classifyProviderError(event.rateLimits?.reachedReason ?? null);
  if (chosen === undefined) return reached;
  const reset = typeof chosen.resetsAtMs === "number" && chosen.resetsAtMs > now ? chosen.resetsAtMs : null;
  const named = classifyWindow(`${chosen.label ?? ""} ${chosen.providerKey ?? ""}`, reset);
  return named.kind !== "unknown" ? named : { ...reached, resetsAt: reset };
}

/** The window a provider's error text names outright ("5-hour limit reached", "weekly limit"); a reset time in prose isn't read. */
export function limitWindowFromErrorText(error: string | null | undefined): LimitWindow {
  return classifyProviderError(error);
}

/** thread.failed only carries the error text: a limit when it says so. */
export function limitFromErrorText(error: string | null | undefined, now = Date.now()): number | null {
  return error && USAGE_LIMIT_TEXT.test(error) ? now + DEFAULT_LIMIT_MS : null;
}
