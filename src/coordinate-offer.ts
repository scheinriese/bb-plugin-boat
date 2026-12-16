// The composer's offer to coordinate from a chat (web/entry-points.tsx,
// CoordinateOffer): which chats get it, and the chats where it was put away.
//
// Never in Team's own chats: the chief's home, any member's home (now or
// before), or a chat an assignment runs in. Team routes that work itself.
//
// A dismissal is per chat and lives in the plugin's kv, so it holds after a
// reload and on every device. Like the UI state (src/ui-state.ts) it isn't a
// setting and stays out of backups.
import type { PluginKvStorage } from "@get-bb/plugin-sdk";
import type { CoordinateOfferDto } from "../contract.ts";
import type { TeamStore } from "./team/store.ts";

/** kv key of the chats whose offer was dismissed (newest last). */
export const COORDINATE_OFFER_KEY = "coordinateOfferDismissed";
/** At most this many dismissals are kept; the oldest go first. */
export const MAX_DISMISSED = 500;
/** A chat starts this many tasks before it's offered. */
export const OFFER_MIN_TASKS = 2;

const MAX_THREAD_ID = 200;

/** The dismissed chats as stored; anything this version doesn't accept is left out. */
export async function readDismissed(kv: Pick<PluginKvStorage, "get">): Promise<string[]> {
  const raw = await kv.get<unknown>(COORDINATE_OFFER_KEY).catch(() => undefined);
  if (!Array.isArray(raw)) return [];
  return raw.filter((id): id is string => typeof id === "string" && id.length > 0 && id.length <= MAX_THREAD_ID);
}

/**
 * Dismissals one at a time, so two at once (two windows) both stick. Each
 * waits for the previous one, whatever happened to it.
 */
export function createDismisser(kv: Pick<PluginKvStorage, "get" | "set">) {
  let queue: Promise<unknown> = Promise.resolve();
  return (threadId: string): Promise<void> => {
    const run = queue.then(async () => {
      const kept = (await readDismissed(kv)).filter((id) => id !== threadId);
      kept.push(threadId);
      await kv.set(COORDINATE_OFFER_KEY, kept.slice(-MAX_DISMISSED));
    });
    queue = run.catch(() => undefined);
    return run;
  };
}

/**
 * Team's own chats: every member's home thread, now and before (archived
 * members included), and the chats their assignments run in. Read whether or
 * not Team is on: turning it off doesn't make the chief's chat a plain one.
 */
export function teamThreadIds(team: Pick<TeamStore, "list">): Set<string> {
  const ids = new Set<string>();
  for (const member of team.list("member")) {
    if (member.homeThreadId) ids.add(member.homeThreadId);
    for (const id of member.previousHomeThreadIds) ids.add(id);
  }
  for (const assignment of team.list("assignment")) if (assignment.threadId) ids.add(assignment.threadId);
  return ids;
}

/**
 * Whether a chat's composer offers to coordinate the tasks it started: a
 * plain chat (not a task chat, not an orchestrator) that started at least
 * OFFER_MIN_TASKS tasks, isn't one of Team's chats, and wasn't dismissed.
 */
export function offersCoordination(input: {
  role: "task" | "orchestrator" | "chat";
  tasks: number;
  team: boolean;
  dismissed: boolean;
}): boolean {
  return input.role === "chat" && input.tasks >= OFFER_MIN_TASKS && !input.team && !input.dismissed;
}

/**
 * The offer for each chat (rpc coordinateOffer): how many tasks it started,
 * or null for no offer. If Team's records can't be read, no chat gets it, so
 * a Team chat never does; the chat's menu still has Coordinate from this chat.
 */
export function coordinateOffers(
  threadIds: readonly string[],
  deps: {
    orchestrators: ReadonlySet<string>;
    /** The chat runs a task (a task chat). */
    runsTask: (threadId: string) => boolean;
    /** How many tasks the chat started. */
    started: (threadId: string) => number;
    team: Pick<TeamStore, "list">;
    dismissed: ReadonlySet<string>;
  },
): Record<string, CoordinateOfferDto> {
  let team: Set<string> | null;
  try {
    team = teamThreadIds(deps.team);
  } catch {
    team = null;
  }
  const result: Record<string, CoordinateOfferDto> = {};
  for (const threadId of threadIds) {
    const role = deps.orchestrators.has(threadId) ? "orchestrator" : deps.runsTask(threadId) ? "task" : "chat";
    const tasks = role === "chat" ? deps.started(threadId) : 0;
    const offered = offersCoordination({
      role,
      tasks,
      team: team === null || team.has(threadId),
      dismissed: deps.dismissed.has(threadId),
    });
    result[threadId] = offered ? { tasks } : null;
  }
  return result;
}
