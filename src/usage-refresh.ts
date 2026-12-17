import type { BbPluginApi } from "@get-bb/plugin-sdk";

/** All Harbormaster callers share one fresh attempt per account in this window. */
export const USAGE_REFRESH_INTERVAL_MS = 3 * 60_000;
export const USAGE_RATE_LIMIT_BACKOFF_MS = [5, 10, 20, 30].map(minutes => minutes * 60_000);
interface RefreshResult {
  kind: "resource" | "account";
  value: unknown;
  error?: unknown;
  message: string | null;
}
interface RefreshState {
  pending?: Promise<RefreshResult>;
  result?: RefreshResult;
  nextAt: number;
  rateLimits: number;
}
// Shared even when more than one reader or UI handler uses the same plugin API.
const states = new WeakMap<BbPluginApi, Map<string, RefreshState>>();
function stateFor(bb: BbPluginApi, source: string, id: string): RefreshState {
  let accounts = states.get(bb);
  if (!accounts) { accounts = new Map(); states.set(bb, accounts); }
  const key = `${source}:${id}`;
  let state = accounts.get(key);
  if (!state) { state = { nextAt: 0, rateLimits: 0 }; accounts.set(key, state); }
  return state;
}
export function lastUsageRefresh(bb: BbPluginApi, source: string, id: string): RefreshResult | undefined {
  return stateFor(bb, source, id).result;
}
export function refreshUsageOnce(
  bb: BbPluginApi, source: string, id: string, kind: RefreshResult["kind"],
  collect: () => Promise<unknown>, failure: (value: unknown) => string | null,
): Promise<RefreshResult> {
  const state = stateFor(bb, source, id);
  if (state.pending) return state.pending;
  if (state.result && Date.now() < state.nextAt) return Promise.resolve(state.result);
  state.nextAt = Date.now() + USAGE_REFRESH_INTERVAL_MS;
  state.pending = Promise.resolve().then(async () => {
    let result: RefreshResult;
    try {
      const value = await collect();
      result = { kind, value, message: failure(value) };
    } catch (error) {
      result = { kind, value: null, error, message: error instanceof Error ? error.message : "Usage check failed" };
    }
    if (/rate.limit(?:ing)? usage checks|\b429\b/i.test(result.message ?? "")) {
      const delay = USAGE_RATE_LIMIT_BACKOFF_MS[Math.min(state.rateLimits++, USAGE_RATE_LIMIT_BACKOFF_MS.length - 1)]!;
      state.nextAt = Date.now() + delay;
    } else {
      if (result.message === null) state.rateLimits = 0;
      state.nextAt = Date.now() + USAGE_REFRESH_INTERVAL_MS;
    }
    state.result = result;
    return result;
  }).finally(() => { state.pending = undefined; });
  return state.pending;
}
