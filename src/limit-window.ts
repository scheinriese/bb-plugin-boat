// Which usage window ran out, and when it resets. A short window (5 hours, a
// day) lifts within hours and leaves the weekly limit alone; the weekly one
// takes the agent out for days. Every handover and limit notice says which it
// was, so nobody reads "hit a usage limit" as "this agent is out".
import type { Provider } from "./store.ts";

export type LimitWindowKind = "short" | "weekly" | "unknown";

export interface LimitWindow {
  kind: LimitWindowKind;
  /** "5-hour", "daily", "3-hour": set for a short window. */
  label: string | null;
  /** When the window resets (epoch ms) as the provider reported it; null: not reported. */
  resetsAt: number | null;
  /** Read from the provider's error text, not from a structured window label: any structured window outranks it. */
  inferred?: true;
}

export const UNKNOWN_WINDOW: LimitWindow = { kind: "unknown", label: null, resetsAt: null };

const NAME: Record<Provider, string> = { claude: "Claude", codex: "Codex" };

/**
 * The window a provider's structured label or key names: bb's rate-limit window
 * label or providerKey ("5-hour limit", "five_hour_opus", "seven_day", "Weekly
 * limit") or a usage reading's window label. Only ever call this on those, never
 * on free text: an agent's own answer says "session", "weekly" and "24h" about
 * other things.
 */
export function classifyWindow(label: string | null | undefined, resetsAt: number | null = null): LimitWindow {
  const value = label ?? "";
  // The weekly limit wins when both are named: it's the one that keeps the agent out longest.
  if (/week|(?<![a-z\d])7[-_ ]?day|seven[-_ ]?day/i.test(value)) return { kind: "weekly", label: null, resetsAt };
  const hours = /(?<![a-z\d])(\d+|five)[-_ ]?(?:hours?|h)(?![a-z])/i.exec(value);
  if (hours !== null) return { kind: "short", label: `${/^five$/i.test(hours[1]!) ? "5" : hours[1]}-hour`, resetsAt };
  // Claude's "session" window is its 5-hour one (the only session window either agent has).
  if (/(?<![a-z])session(?![a-z])/i.test(value)) return { kind: "short", label: "5-hour", resetsAt };
  if (/(?<![a-z])daily(?![a-z])/i.test(value)) return { kind: "short", label: "daily", resetsAt };
  return { kind: "unknown", label: null, resetsAt };
}

/**
 * The window a provider's error message names, only when it says so outright:
 * "5-hour limit reached", "weekly limit". Anything vaguer ("try again in 2 days
 * 3 hours", "session") stays unknown. Never pass an agent's own answer here.
 */
export function classifyProviderError(error: string | null | undefined): LimitWindow {
  const value = error ?? "";
  if (/(?<![a-z\d])weekly (?:usage )?limit/i.test(value)) return { kind: "weekly", label: null, resetsAt: null, inferred: true };
  const hours = /(?<![a-z\d])(\d+|five)-hour (?:usage )?limit/i.exec(value);
  if (hours !== null) return { kind: "short", label: `${/^five$/i.test(hours[1]!) ? "5" : hours[1]}-hour`, resetsAt: null, inferred: true };
  return UNKNOWN_WINDOW;
}

const rank = (window: LimitWindow): number => (window.kind === "unknown" ? 0 : window.inferred ? 1 : 2);

/** Merge what sources know: a structured window beats one read from error text, an earlier source wins a tie, a reported reset is kept. */
export function mergeWindows(...windows: (LimitWindow | null | undefined)[]): LimitWindow {
  const known = windows.filter((window): window is LimitWindow => window != null);
  const best = known.reduce((top, window) => (rank(window) > rank(top) ? window : top), known[0] ?? UNKNOWN_WINDOW);
  const resetsAt = best.resetsAt ?? known.find((window) => window.kind === best.kind && window.resetsAt !== null)?.resetsAt ?? null;
  return { ...best, resetsAt };
}

const DAY_NAMES = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const MONTH_NAMES = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/** "18:40 UTC" within a day, "Fri 18 Dec 18:40 UTC" later. */
export function resetClock(at: number, now = Date.now()): string {
  const date = new Date(at);
  const time = `${String(date.getUTCHours()).padStart(2, "0")}:${String(date.getUTCMinutes()).padStart(2, "0")} UTC`;
  if (at - now < 24 * 3_600_000) return time;
  return `${DAY_NAMES[date.getUTCDay()]} ${date.getUTCDate()} ${MONTH_NAMES[date.getUTCMonth()]} ${time}`;
}

/** "5-hour limit", "weekly limit" or "usage limit". */
export function windowName(window: LimitWindow): string {
  if (window.kind === "weekly") return "weekly limit";
  if (window.kind === "short" && window.label !== null) return `${window.label} limit`;
  return "usage limit";
}

function resetNote(window: LimitWindow, now: number, withUnknown: boolean): string {
  const reset = window.resetsAt !== null && window.resetsAt > now ? `resets ${resetClock(window.resetsAt, now)}` : null;
  if (window.kind === "unknown" && withUnknown) return ` (window unknown${reset === null ? "" : `, ${reset}`})`;
  return reset === null ? "" : ` (${reset})`;
}

/**
 * Past tense, for a limit an agent hit: "Codex reached its 5-hour limit (resets 18:40 UTC)",
 * "Codex hit a usage limit (window unknown)".
 */
export function limitHitText(provider: Provider, window: LimitWindow, now = Date.now()): string {
  const name = NAME[provider];
  if (window.kind === "unknown") return `${name} hit a usage limit${resetNote(window, now, true)}`;
  return `${name} reached its ${windowName(window)}${resetNote(window, now, true)}`;
}

/**
 * What the limit means for new work. A short window lifts by itself and leaves
 * the weekly limit alone, so nothing here moves routine work to the other
 * agent; only a spent weekly limit says new tasks can go elsewhere until it
 * resets, and for Claude that is another Claude account before Codex.
 */
export function limitAdvice(provider: Provider, window: LimitWindow): string {
  const name = NAME[provider];
  if (window.kind === "weekly") {
    // Claude first for all work: another Claude account before the Codex fallback.
    if (provider === "claude") return `Its weekly limit ran out, so ${name} can't take new tasks on this account until it resets. Switch to another Claude account first (\`boat ai accounts claude-subscription\`, then \`boat ai switch claude-subscription <account>\`); use Codex only if no Claude account has room.`;
    return `Its weekly limit ran out, so ${name} can't take new tasks until it resets. Consider sending new dispatches to Claude until then.`;
  }
  if (window.kind === "short") return `Its weekly limit isn't affected, so new tasks can still use ${name} after the reset.`;
  return `Check \`bb boat relay status\` for its limits before treating ${name} as out.`;
}

/** The part of a usage reading the window text needs (AgentQuota fits it). */
export interface WindowReading {
  usedPercent: number;
  resetsAt: string | null;
  /** "Weekly limit", "5-hour limit", "Usage limit (hit)". */
  window: string;
  /** Set while a failed turn's limit holds the agent back (epoch ms). */
  blockedUntil?: number;
  /** The window a recorded limit hit named, when the provider said. */
  limitWindow?: LimitWindow;
}

/**
 * The window a reading is about. A recorded limit hit names its own window and
 * reset (its estimated "until" is a guess and never shown as a reset); a
 * usage reading's binding window carries the label and the reset the source gave.
 */
export function readingWindow(reading: WindowReading): LimitWindow {
  const parsed = Date.parse(reading.resetsAt ?? "");
  const own = reading.window === "Usage limit (hit)" ? UNKNOWN_WINDOW : classifyWindow(reading.window, Number.isFinite(parsed) ? parsed : null);
  return mergeWindows(reading.limitWindow, own);
}

/**
 * One agent's limit status in a sentence: "Claude reached its 5-hour limit (resets 18:40 UTC)" for
 * a limit it hit, "Claude is at 97% of its weekly limit (resets Fri 18 Dec 18:40 UTC)" near one,
 * "Claude is at 97% of a usage limit (window unknown)" when no window is named.
 */
export function readingText(provider: Provider, reading: WindowReading, now = Date.now()): string {
  const window = readingWindow(reading);
  if (reading.blockedUntil !== undefined && reading.blockedUntil > now) return limitHitText(provider, window, now);
  const used = `${Math.round(reading.usedPercent)}%`;
  if (window.kind === "unknown") return `${NAME[provider]} is at ${used} of a usage limit${resetNote(window, now, true)}`;
  return `${NAME[provider]} is at ${used} of its ${windowName(window)}${resetNote(window, now, true)}`;
}
