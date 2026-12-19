// Auto delivery (docs/team/SPEC.md §5.12). A project the owner set to ship
// automatically ships its tasks (or merges their pull requests) without a
// per-item OK, but only when the plugin verifies it, right before the push or
// merge: an independent review task approved exactly this head on exactly
// this base, and the checks passed on it. For pushes the plugin runs the
// checks itself at the pinned commit (src/auto-checks.ts); for pull requests
// it reads GitHub's checks on the head. No agent's words count as either.
//
// Only the owner's own words in the project's orchestrator chat turn it on or
// resume it (ownerWords below, for boat_delivery_policy): an unambiguous
// command in a turn they started, each message used once. bb tells a plugin's
// RPC handler only "a client" for its app and its CLI alike, so no settings
// switch can: it would let an agent with CLI access turn it on. Turning it
// off, pausing a project and pausing every project are stricter, so anyone
// may, and they stop a ship on its way until the moment it's pushed. The
// policy covers the repos and base branches it was approved for; a change
// revokes it. Hard limits stay whatever the policy says: base branches only,
// the project's repos only, no force-push, no branch deletion, GitHub's
// branch rules and required reviews, and the owner-only actions (discard,
// paid starts, the largest sandboxes) never consult this.
import { randomUUID } from "node:crypto";
import type Database from "better-sqlite3";
import { covers, policyScope, sameChecks, type AutoPolicy, type ConsentSubject, type OwnerConsent } from "../contract-consent.ts";
import { AUTO_ON_PHRASE, autoSettingsPath, autoShipEntrySchema, type AutoShipEntry, type AutoShipProject, type AutoShipState } from "../contract-auto.ts";
import type { PullRequestFacts } from "../contract-merge.ts";
import type { RepoHead } from "../contract-team.ts";
import { checkLabel, checksHash, checkStates, type CheckRun, type CheckTarget, type ProjectCheck } from "./auto-checks.ts";
import { affirmative, chiefAffirmative } from "./owner-intent.ts";
import { assertOwnerConsent, isHeardFromOwner, type OwnerMessage } from "./owner-consent.ts";
import { landing, type BoatProject, type ProjectStore } from "./projects.ts";
import { approvalOnHold, sameHeads, shortSha, type HeadRead } from "./review-heads.ts";
import { TaskError, type BoatService } from "./service.ts";
import type { Task } from "./store.ts";
import type { ShipPin } from "./providers/types.ts";
export { AUTO_SHIP_MIGRATIONS } from "./store.ts";
import { headChange, reviewedHeads, waitOut, type ShipConsent, type ShippedRepo } from "./team/consent.ts";
import { reviewState } from "./board.ts";
import { notOwnersTurn, type TurnOrigin } from "./turn-origins.ts";

let holdMs = 30_000;
/** The 30-second hold before an automatic ship or merge (and before a new policy ships anything), shortened for tests. */
export function setAutoHoldForTests(ms: number): void {
  holdMs = ms;
}
export const autoHoldMs = () => holdMs;

type Row = Record<string, unknown>;
type EntryInput = Pick<AutoShipEntry, "projectId" | "kind" | "by"> & Partial<Omit<AutoShipEntry, "id" | "at" | "projectId" | "kind" | "by">>;

/** The audit: every policy change and every automatic ship or merge, never deleted. */
export class AutoShipLog {
  private readonly db: () => Database.Database;

  constructor(db: () => Database.Database) {
    this.db = db;
  }

  add(input: EntryInput): AutoShipEntry {
    const entry = autoShipEntrySchema.parse({
      taskId: null, title: null, repo: null, baseBranch: null, head: null, base: null, landedSha: null, prUrl: null,
      reviewTaskId: null, checks: null, policyId: null, ref: null, detail: null, undoneAt: null, undoRef: null,
      ...input,
      id: `as_${randomUUID().replaceAll("-", "").slice(0, 16)}`,
      at: new Date().toISOString(),
    });
    this.db()
      .prepare(`INSERT INTO auto_ship_log (id, project_id, kind, task_id, data, created_at) VALUES (?, ?, ?, ?, ?, ?)`)
      .run(entry.id, entry.projectId, entry.kind, entry.taskId, JSON.stringify(entry), entry.at);
    return entry;
  }

  get(id: string): AutoShipEntry | null {
    const row = this.db().prepare(`SELECT data FROM auto_ship_log WHERE id = ?`).get(id) as Row | undefined;
    return row === undefined ? null : autoShipEntrySchema.parse(JSON.parse(String(row.data)));
  }

  /** Newest first. */
  list(options: { projectId?: string; kinds?: readonly AutoShipEntry["kind"][]; limit?: number } = {}): AutoShipEntry[] {
    const where: string[] = [];
    const params: unknown[] = [];
    if (options.projectId !== undefined) {
      where.push("project_id = ?");
      params.push(options.projectId);
    }
    if (options.kinds?.length) {
      where.push(`kind IN (${options.kinds.map(() => "?").join(", ")})`);
      params.push(...options.kinds);
    }
    const rows = this.db()
      .prepare(`SELECT data FROM auto_ship_log ${where.length ? `WHERE ${where.join(" AND ")}` : ""} ORDER BY created_at DESC, rowid DESC LIMIT ?`)
      .all(...params, options.limit ?? 50) as Row[];
    return rows.map((row) => autoShipEntrySchema.parse(JSON.parse(String(row.data))));
  }

  /** Mark a ship or merge undone (its revert commit or revert pull request). */
  undone(id: string, undoRef: string): AutoShipEntry {
    const entry = this.get(id);
    if (entry === null) throw new Error(`No auto-ship entry ${id}.`);
    const next = { ...entry, undoneAt: new Date().toISOString(), undoRef };
    this.db().prepare(`UPDATE auto_ship_log SET data = ? WHERE id = ?`).run(JSON.stringify(next), id);
    return next;
  }

  /** Has this owner message already turned auto-ship on (or resumed it)? Each one counts once, ever. */
  usedMessage(threadId: string, messageId: string): boolean {
    return this.db().prepare(`SELECT 1 FROM auto_ship_state WHERE key = ?`).get(messageKey(threadId, messageId)) !== undefined;
  }

  useMessage(threadId: string, messageId: string): void {
    this.db().prepare(`INSERT INTO auto_ship_state (key, value) VALUES (?, ?) ON CONFLICT(key) DO NOTHING`).run(messageKey(threadId, messageId), new Date().toISOString());
  }

  /**
   * A request to stop a project's auto-ship ("*": Pause all), recorded even
   * when it changed nothing (already paused or off): an owner message written
   * before it never turns auto-ship on, however long it sat in bb's queue.
   */
  noteStop(projectId: string, at = Date.now()): void {
    const before = this.stopRequested(projectId) ?? 0;
    if (at > before) this.db().prepare(`INSERT INTO auto_ship_state (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`).run(stopKey(projectId), String(at));
  }

  /** When a stop of this project ("*": of all) was last requested (ms); null if never. */
  stopRequested(projectId: string): number | null {
    const row = this.db().prepare(`SELECT value FROM auto_ship_state WHERE key = ?`).get(stopKey(projectId)) as Row | undefined;
    const at = row === undefined ? NaN : Number(row.value);
    return Number.isFinite(at) ? at : null;
  }
}

const messageKey = (threadId: string, messageId: string) => `used-message:${threadId}:${messageId}`;
const stopKey = (projectId: string) => `stop-requested:${projectId}`;

/** The owner's words in a project's orchestrator chat (ownerWords) or the chief's chat (chiefWords): the only proof turnOn takes. */
export interface OwnerWords {
  readonly projectId: string;
  readonly threadId: string;
  readonly messageId: string;
  readonly quote: string;
  /** When the owner wrote it (ms): a Pause or Turn off after that, even before it's spent, voids it. */
  readonly at: number;
  /** chief-chat: one message may name several projects, so each project spends it once (`<message>#<project>`). */
  readonly useKey?: string;
  readonly source?: AutoPolicy["source"];
}
const spoken = new WeakSet<object>();

/**
 * An approval the owner said in the chief's chat (src/team/chief-consent.ts),
 * as the ship and merge guards use it: what it's bound to, whether it's still
 * live, its one use, and where to note what became of it.
 */
export interface ApprovedWork {
  readonly id: string;
  readonly subject: Extract<ConsentSubject, { kind: "ship" | "merge" }>;
  /** When the owner wrote the words it came from (ms): they cover a project's checks only as they were then. */
  readonly writtenAt: number;
  /** Why it can't be used now, or null. */
  problem(): string | null;
  /** Spend it, the last word before the push or merge; throws if it's no longer live. */
  spend(): void;
  settle(outcome: string): void;
}

/** What a refused approved ship tells the caller to do next. */
const ASK_AGAIN = "The owner's OK in the chief's chat covered only the commits a review approved then: request a new review of the work now (boat_review), and once it approves, the owner can OK it again.";

/** What a refusal tells the orchestrator to do next. */
const REREVIEW = "Request a new independent review of these exact commits (boat_review); it ships automatically once that review approves them, with no OK from the owner.";

type Target =
  | { kind: "none" }
  | { kind: "refused"; reason: string; hint: string }
  | { kind: "auto"; project: BoatProject; policy: AutoPolicy };

interface ReviewedPush { reviewId: string; heads: RepoHead[] }
interface ReviewedPullRequest { reviewId: string; pr: { url: string; head: string; base: string; baseBranch: string } }

export interface AutoShipDeps {
  db: () => Database.Database;
  projects: ProjectStore;
  service: Pick<BoatService, "store" | "readHeads" | "runChecks" | "assertSameTurn">;
  /** A push notice on the owner's devices (always sent: policy changes and failures). */
  notify(notice: { title: string; body: string; threadId?: string }): Promise<void>;
  changed(): void;
  warn(message: string): void;
  github: {
    pullRequest(repo: string, url: string, signal?: AbortSignal): Promise<PullRequestFacts>;
    markReady(facts: PullRequestFacts, signal?: AbortSignal): Promise<void>;
    api(args: string[], signal?: AbortSignal): Promise<unknown>;
  };
  /** src/merge.ts mergeTaskPullRequest: --match-head-commit under the task's claim. */
  /** The guard may return its last word, called right before the merge request with nothing awaited between. */
  merge(id: string, facts: PullRequestFacts, signal: AbortSignal | undefined, guard: (task: Task) => Promise<void | (() => void)>, approval: string): Promise<"merged" | "queued">;
}

/**
 * An automatic ship or merge on its way, from its first check until the push
 * or merge is submitted: a kill switch aborts it in any phase, and `live`
 * (below) refuses once it has.
 */
interface Flight {
  projectId: string;
  taskId: string;
  title: string;
  phase: "checks" | "hold" | "shipping";
  until: string | null;
  controller: AbortController;
  /** The controller, and the caller's signal. */
  signal: AbortSignal;
  stopped: boolean;
}

export class AutoShip {
  readonly log: AutoShipLog;
  private readonly flights = new Map<string, Flight>();

  private readonly deps: AutoShipDeps;

  constructor(deps: AutoShipDeps) {
    this.deps = deps;
    this.log = new AutoShipLog(deps.db);
    // A save that changes the repos, base branches or checks revokes the policy: say so, and stop what's on its way.
    deps.projects.onAutoRevoked = (project, policy, reason) => this.revoked(project, policy, reason);
    // A change of a project's own checks is always the owner's to know, whoever made it.
    deps.projects.onChecksChanged = (project, removed) => this.checksChanged(project, removed);
  }

  // ---------------------------------------------------------------- the policy

  /** off, starting (its hold), on, or paused (Pause or Pause all). */
  stateOf(project: BoatProject, now = Date.now()): AutoShipProject["state"] {
    const policy = project.delivery === "auto" ? project.autoShip : null;
    if (!policy || !covers(policy, project)) return "off";
    if (policy.pausedAt !== null) return "paused";
    return Date.parse(policy.effectiveAt) > now ? "starting" : "on";
  }

  project(project: BoatProject): AutoShipProject {
    const state = this.stateOf(project);
    return {
      projectId: project.id,
      name: project.name,
      baseBranch: project.repos[0]?.baseBranch ?? "main",
      landing: landing(project),
      policy: state === "off" ? null : (project.autoShip ?? null),
      state,
      held: [...this.flights.values()].filter((flight) => flight.projectId === project.id).map(({ taskId, title, projectId, phase, until }) => ({ taskId, title, projectId, phase, until })),
      orchestratorThreadId: this.deps.service.store.orchestrators().find((entry) => entry.projectId === project.id)?.threadId ?? null,
    };
  }

  state(projectId?: string): AutoShipState {
    const projects = this.deps.projects.list().filter((project) => projectId === undefined || project.id === projectId);
    return {
      holdSeconds: Math.round(holdMs / 1000),
      projects: projects.map((project) => this.project(project)),
      entries: this.log.list({ ...(projectId ? { projectId } : {}), limit: 50 }),
    };
  }

  /**
   * The owner's words in the project's orchestrator chat (boat_delivery_policy),
   * checked by ownerWords: on, or on again after a pause or Turn off. Each
   * message counts once, so a pause always needs new words to undo it.
   */
  enableFromChat(words: OwnerWords): AutoShipProject {
    if (!spoken.has(words)) throw new Error("Only the owner's own words in this project's orchestrator chat turn auto-ship on.");
    spoken.delete(words);
    const project = this.deps.projects.get(words.projectId);
    if (project === null) throw new TaskError(`There is no project ${words.projectId}.`, "not_found");
    const key = words.useKey ?? words.messageId;
    if (this.log.usedMessage(words.threadId, key))
      throw new TaskError("Auto-ship is still off: that message of the owner's was already used once. After a pause or Turn off, only a new message of theirs turns it on again.", "approval_stale");
    const stopped = this.lastStop(words.projectId);
    if (stopped !== null && !(words.at > stopped))
      throw new TaskError("Auto-ship is still off: the owner wrote that before it was last paused or turned off. Only a new message of theirs, after that, turns it on again.", "approval_stale");
    // The policy covers the project and its checks as they are now: the owner's words must have come after both.
    // (A project removed and added again is a new one, checks and all.)
    if (!(Date.parse(project.createdAt) < words.at))
      throw new TaskError(`Auto-ship is still off: ${project.name} was added after the owner wrote that, so their words don't cover it. Only a new message of theirs, after that, turns it on.`, "approval_stale");
    if (project.checksAt !== undefined && !(Date.parse(project.checksAt) < words.at))
      throw new TaskError(`Auto-ship is still off: ${project.name}'s checks changed after the owner wrote that, so their words don't cover them. Only a new message of theirs, after that, turns it on.`, "approval_stale");
    // Used now even when it's already on, so it can't undo a later Pause.
    this.log.useMessage(words.threadId, key);
    const state = this.stateOf(project);
    if (state === "on" || state === "starting") return this.project(project);
    return this.turnOn(words.projectId, { ref: words.messageId, threadId: words.threadId, quote: words.quote, source: words.source ?? "chat" }, state === "paused" ? "resumed" : "on");
  }

  private turnOn(projectId: string, from: Pick<AutoPolicy, "ref" | "threadId" | "quote" | "source">, kind: "on" | "resumed"): AutoShipProject {
    const project = this.deps.projects.get(projectId);
    if (project === null) throw new TaskError(`There is no project ${projectId}.`, "not_found");
    const now = Date.now();
    const policy: AutoPolicy = {
      id: `pol_${randomUUID().replaceAll("-", "").slice(0, 16)}`,
      kind: "policy",
      projectId,
      mode: "auto",
      ...from,
      scope: policyScope(project.repos),
      at: new Date(now).toISOString(),
      effectiveAt: new Date(now + holdMs).toISOString(),
      pausedAt: null,
      landing: landing(project),
      // The checks it ships on: the project's own as they are now, or (absent) each commit's package.json scripts.
      ...(project.checks?.length ? { checks: project.checks.map(({ name, command, repo }) => ({ name, command, ...(repo !== undefined ? { repo } : {}) })) } : {}),
    };
    const saved = this.deps.projects.setAutoPolicy(projectId, policy);
    this.log.add({ projectId, kind, by: from.source === "chief-chat" ? "chief" : "chat", policyId: policy.id, ref: from.ref, detail: `“${from.quote.slice(0, 200)}”` });
    const seconds = Math.round(holdMs / 1000);
    void this.deps
      .notify({
        title: `Auto-ship turned on for ${project.name}`,
        body: `It starts in ${seconds} s: ${project.name}'s work then ${policy.landing === "pr" ? "merges" : "ships to its base branch"} after an independent review approves it and its checks pass.${policy.landing === "push" ? ` ${checksLine(policy.checks)}` : ""} Cancel or pause it in ${autoSettingsPath(project.name)}.`,
        threadId: from.threadId,
      })
      .catch((error: unknown) => this.deps.warn(`auto-ship notice: ${error instanceof Error ? error.message : String(error)}`));
    this.deps.changed();
    return this.project(saved);
  }

  /** Back to per-item OKs: anyone (it's stricter), also Cancel during the hold. Stops ships on their way. */
  turnOff(projectId: string, by: AutoShipEntry["by"]): AutoShipProject {
    const project = this.deps.projects.get(projectId);
    if (project === null) throw new TaskError(`There is no project ${projectId}.`, "not_found");
    // Recorded even when it's already off: words written before it never turn it on.
    this.log.noteStop(projectId);
    this.stop(projectId);
    if (project.delivery !== "auto") return this.project(project);
    const saved = this.deps.projects.setAutoPolicy(projectId, null);
    this.log.add({ projectId, kind: "off", by, policyId: project.autoShip?.id ?? null });
    this.deps.changed();
    return this.project(saved);
  }

  /** This project's kill switch: anyone, instant, ships on their way included. Only the owner's new words resume it. */
  pause(projectId: string, by: AutoShipEntry["by"]): AutoShipProject {
    const project = this.deps.projects.get(projectId);
    if (project === null) throw new TaskError(`There is no project ${projectId}.`, "not_found");
    // Recorded even when it's already paused: words written before it never resume it.
    this.log.noteStop(projectId);
    this.stop(projectId);
    const policy = project.delivery === "auto" ? project.autoShip : null;
    if (!policy || policy.pausedAt !== null) return this.project(project);
    const saved = this.deps.projects.setAutoPolicy(projectId, { ...policy, pausedAt: new Date().toISOString() });
    this.log.add({ projectId, kind: "paused", by, policyId: policy.id });
    this.deps.changed();
    return this.project(saved);
  }

  /** Every project's kill switch: anyone, instant. Each project resumes only with the owner's new words in its chat. Returns how many it paused. */
  pauseAll(by: AutoShipEntry["by"]): number {
    this.log.noteStop("*");
    this.stop(null);
    const at = new Date().toISOString();
    let paused = 0;
    for (const project of this.deps.projects.list()) {
      const policy = project.delivery === "auto" ? project.autoShip : null;
      if (!policy || policy.pausedAt !== null) continue;
      this.deps.projects.setAutoPolicy(project.id, { ...policy, pausedAt: at });
      paused += 1;
    }
    this.log.add({ projectId: "*", kind: "paused-all", by, detail: `${paused} project${paused === 1 ? "" : "s"} paused` });
    this.deps.changed();
    return paused;
  }

  /** A save changed what the policy covered (ProjectStore.onAutoRevoked): it's off now. */
  private revoked(project: BoatProject, policy: AutoPolicy, reason: string): void {
    this.stop(project.id);
    this.log.add({ projectId: project.id, kind: "off", by: "plugin", policyId: policy.id, detail: `Turned off: ${reason}. Only the owner's new words in the chat turn it on for the project as it is now.` });
    void this.deps
      .notify({ title: `Auto-ship turned off for ${project.name}`, body: `${reason[0]!.toUpperCase()}${reason.slice(1)}, so the owner's approval no longer covers it.`, threadId: policy.threadId })
      .catch((error: unknown) => this.deps.warn(`auto-ship notice: ${error instanceof Error ? error.message : String(error)}`));
    this.deps.changed();
  }

  /** A save changed a project's own checks and revoked no policy (ProjectStore.onChecksChanged): a notice, always sent. */
  private checksChanged(project: BoatProject, removed = false): void {
    void this.deps
      .notify({
        title: `Checks changed for ${project.name}`,
        body: removed
          ? `${project.name} was removed, and its own checks with it: ${describeChecks(project.checks ?? [])}. If that wasn't you, add it again from your terminal.`
          : `${checksLine(project.checks, true)} If that wasn't you, set them again from your terminal (bb boat project set ${project.id} --check).`,
      })
      .catch((error: unknown) => this.deps.warn(`checks notice: ${error instanceof Error ? error.message : String(error)}`));
    this.deps.changed();
  }

  /** Abort the ships and merges on their way in a project (null: all). */
  private stop(projectId: string | null): void {
    for (const flight of this.flights.values()) if (projectId === null || flight.projectId === projectId) flight.controller.abort();
  }

  /**
   * The owner's words in this chat, for boat_delivery_policy: the current
   * turn was started by the owner (bb's dispatch record: initiator user, no
   * sending thread, no plugin's id, not through bb's CLI or SDK;
   * notOwnersTurn), so never a relay, another chat's message, an agent's
   * turn, a tool result, a plugin's message or a send through bb's CLI or
   * SDK; it's their latest message in this chat, never
   * used before, written after the last Pause or Turn off (TurnOrigin.at),
   * and the whole message is a command to turn auto-ship on
   * (src/owner-intent.ts);
   * `quote` is that command, verbatim; and the chat is this project's
   * orchestrator.
   */
  ownerWords(input: { threadId: string; projectId: string; quote: string; origin: TurnOrigin | undefined; latest: { id?: string; preview?: string } | undefined }): { ok: true; words: OwnerWords } | { ok: false; reason: string } {
    const orchestrator = this.deps.service.store.orchestrators().find((entry) => entry.threadId === input.threadId);
    if (!orchestrator || orchestrator.projectId !== input.projectId)
      return { ok: false, reason: "Only this project's own orchestrator chat can turn its auto-ship on, and this chat isn't it" };
    const notOwners = notOwnersTurn(input.origin);
    if (notOwners) return { ok: false, reason: `Only the owner's own message in this chat turns auto-ship on, and ${notOwners}` };
    const origin = input.origin!;
    const latest = input.latest;
    const preview = (latest?.preview ?? "").trim();
    const seen = preview.replace(/(…|\.\.\.)$/, "").trim();
    if (!latest?.id || seen === "" || !origin.input.trim().startsWith(seen))
      return { ok: false, reason: "The owner's words must be their latest message in this chat, and this turn's message isn't it" };
    if (this.log.usedMessage(input.threadId, latest.id))
      return { ok: false, reason: "That message of the owner's was already used once to turn auto-ship on; after a pause or Turn off, only a new message of theirs turns it on again" };
    const stopped = this.lastStop(input.projectId);
    if (stopped !== null && !(origin.at > stopped))
      return { ok: false, reason: "The owner wrote that before auto-ship was last paused or turned off; only a new message of theirs, after that, turns it on again" };
    const said = affirmative(origin.input, "auto");
    if (!said.ok) return { ok: false, reason: `The owner's message isn't an unambiguous command to turn auto-ship on: ${said.reason}. Ask them to say it plainly, for example "${AUTO_ON_PHRASE}"` };
    const quote = input.quote.trim();
    if (quote.length < 4 || !origin.input.includes(quote) || !affirmative(quote, "auto").ok)
      return { ok: false, reason: "Quote the owner's command verbatim from their latest message in this chat (their whole command to turn auto-ship on)" };
    const words: OwnerWords = Object.freeze({ projectId: input.projectId, threadId: input.threadId, messageId: latest.id, quote, at: origin.at });
    spoken.add(words);
    return { ok: true, words };
  }

  /**
   * The owner's words in the chief's chat (team_owner_approve,
   * docs/team/SPEC.md §5.13): `message` is the one src/team/chief-consent.ts
   * verified (their own typed turn in the chief's current home chat, their
   * latest message there). For this project: the whole message is the
   * command and names it or all projects ("Turn on auto-ship for all
   * projects"); it wasn't used for this project before; and it was written
   * after the project was last paused or turned off. The rest is as in the
   * orchestrator chat: the 30-second hold, the notice, Cancel and Undo.
   */
  chiefWords(input: { message: OwnerMessage; projectId: string; all: boolean; quote: string }): { ok: true; words: OwnerWords } | { ok: false; reason: string } {
    if (!isHeardFromOwner(input.message)) return { ok: false, reason: "Only the owner's own words in the chief's chat count" };
    const message = input.message;
    const project = this.deps.projects.get(input.projectId);
    if (project === null) return { ok: false, reason: `There is no project ${input.projectId}` };
    const known = this.deps.projects.list().map((entry) => ({ id: entry.id, name: entry.name }));
    const said = chiefAffirmative(message.text, { kind: "auto", projects: input.all ? "all" : [{ id: project.id, name: project.name }], known });
    if (!said.ok) return { ok: false, reason: `The owner's message isn't an unambiguous command to turn auto-ship on for ${project.name}: ${said.reason}` };
    const quote = input.quote.trim();
    if (quote.length < 4 || !message.text.includes(quote)) return { ok: false, reason: "Quote the owner's command verbatim from their latest message in this chat" };
    const useKey = `${message.messageId}#${project.id}`;
    if (this.log.usedMessage(message.threadId, useKey))
      return { ok: false, reason: `That message of the owner's was already used once for ${project.name}; after a pause or Turn off, only a new message of theirs turns it on again` };
    const stopped = this.lastStop(project.id);
    if (stopped !== null && !(message.at > stopped))
      return { ok: false, reason: `The owner wrote that before auto-ship was last paused or turned off for ${project.name}; only a new message of theirs, after that, turns it on again` };
    // Their words cover the projects as they were when they wrote: not one made or changed (its repos re-pointed, say) since.
    if (!(Date.parse(project.createdAt) < message.at)) return { ok: false, reason: `${project.name} was added after the owner's message, so their words don't cover it` };
    if (!(Date.parse(project.updatedAt) < message.at)) return { ok: false, reason: `${project.name} changed after the owner's message, so their words don't cover it; only a new message of theirs turns it on` };
    const words: OwnerWords = Object.freeze({ projectId: project.id, threadId: message.threadId, messageId: message.messageId, quote, at: message.at, useKey, source: "chief-chat" as const });
    spoken.add(words);
    return { ok: true, words };
  }

  /**
   * When this project's auto-ship was last paused or turned off (ms), by
   * anyone, or a stop of it was last requested (a Pause, Turn off or Pause all
   * that changed nothing counts too); null if never.
   */
  private lastStop(projectId: string): number | null {
    const own = this.log.list({ projectId, kinds: ["paused", "off"], limit: 1 })[0];
    const all = this.log.list({ projectId: "*", kinds: ["paused-all"], limit: 1 })[0];
    const times = [own, all].filter((entry) => entry !== undefined).map((entry) => Date.parse(entry.at));
    for (const requested of [this.log.stopRequested(projectId), this.log.stopRequested("*")]) if (requested !== null) times.push(requested);
    return times.length ? Math.max(...times) : null;
  }

  // ---------------------------------------------------------------- the guard

  /**
   * Is this task's ship automatic? none: not an auto project (the per-item
   * paths apply); refused: it is, but not now or not this; auto: go on to the
   * review, head and checks.
   */
  target(task: Task, threadId: string | null | undefined): Target {
    const project = autoProjectFor(this.deps.projects.list(), task);
    if (project === null) return { kind: "none" };
    const policy = project.autoShip!;
    if (!threadId || threadId !== task.orchestratorThreadId)
      return { kind: "refused", reason: "only the task's own orchestrator chat ships it automatically", hint: "Call this from the chat that runs the task." };
    for (const extra of task.extraRepos) {
      const listed = project.repos.some((entry) => entry.repo.toLowerCase() === extra.repo.toLowerCase() && entry.baseBranch === extra.baseBranch);
      if (!listed)
        return { kind: "refused", reason: `${extra.repo} (base ${extra.baseBranch}) isn't one of ${project.name}'s repos, and work outside the project's repos ships only on the owner's OK`, hint: "Ask the owner for an explicit OK to ship it in this chat." };
    }
    if (policy.pausedAt !== null)
      return { kind: "refused", reason: `auto-ship is paused for ${project.name}`, hint: `Tell the owner it's paused: they resume it by saying so in this chat ("Resume auto-ship"), or give an explicit OK to ship this one here.` };
    if (Date.parse(policy.effectiveAt) > Date.now())
      return { kind: "refused", reason: `auto-ship for ${project.name} starts at ${policy.effectiveAt} (its ${Math.round(holdMs / 1000)}-second hold)`, hint: "Try again after that." };
    return { kind: "auto", project, policy };
  }

  /** The approving independent review a push ship needs: its task and the head it recorded. */
  reviewedPush(task: Task): { ok: true; review: ReviewedPush } | { ok: false; reason: string; hint: string } {
    const reviewed = reviewedHeads(this.deps.service.store, task.id);
    if (!reviewed.ok) return { ok: false, reason: reviewed.reason, hint: REREVIEW };
    const independent = this.independent(task, reviewed.reviewId);
    if (independent !== null) return { ok: false, reason: independent, hint: REREVIEW };
    return { ok: true, review: { reviewId: reviewed.reviewId, heads: reviewed.heads } };
  }

  /** Why this review isn't an independent review task of this task; null if it is. */
  private independent(task: Task, reviewId: string): string | null {
    const review = this.deps.service.store.get(reviewId);
    if (!review || review.role !== "review" || review.parentTaskId !== task.id || review.id === task.id)
      return `the approval ${reviewId} isn't an independent review task of ${task.id}`;
    return null;
  }

  /** A ship or merge on its way: shown in Delivery, and stopped by any kill switch until it's submitted. */
  private startFlight(project: BoatProject, task: Task, signal: AbortSignal | undefined): Flight {
    const previous = this.flights.get(task.id);
    if (previous) throw new TaskError(`Not shipped: ${task.title} is already on its way.`, "ship_in_progress");
    const controller = new AbortController();
    const flight: Flight = {
      projectId: project.id, taskId: task.id, title: task.title, phase: "checks", until: null, controller,
      signal: signal ? AbortSignal.any([controller.signal, signal]) : controller.signal, stopped: false,
    };
    this.flights.set(task.id, flight);
    this.deps.changed();
    return flight;
  }

  private endFlight(flight: Flight): void {
    if (this.flights.get(flight.taskId) === flight) {
      this.flights.delete(flight.taskId);
      this.deps.changed();
    }
  }

  /**
   * The policy, now, for a ship on its way: refuses once a kill switch
   * stopped it, or once the policy it started under is no longer on. Called
   * after every awaited step, and last with nothing awaited before the push
   * or merge, so a Pause any time before that stops it.
   */
  private live(flight: Flight, project: BoatProject, policy: AutoPolicy, task: Task, threadId: string | null | undefined, what: "ship" | "merge"): void {
    const not = what === "ship" ? "Not shipped" : "Not merged";
    const nothing = what === "ship" ? "nothing was pushed" : "nothing was merged";
    if (flight.controller.signal.aborted) {
      if (!flight.stopped) {
        flight.stopped = true;
        this.log.add({ projectId: project.id, kind: "stopped", by: "plugin", taskId: task.id, title: task.title, repo: task.repo, baseBranch: task.baseBranch, policyId: policy.id, detail: `A kill switch stopped it (${flight.phase === "hold" ? "in its hold" : flight.phase === "checks" ? "while the checks ran" : "before it was submitted"})` });
      }
      throw new TaskError(`${not}: auto-ship was paused or turned off for ${project.name} before it ${what === "ship" ? "shipped" : "merged"}, and ${nothing}.`, "auto_paused", "Tell the owner; once they resume it, ship again.");
    }
    if (flight.signal.aborted) throw new TaskError(`${not}: it was stopped before it ${what === "ship" ? "shipped" : "merged"}, and ${nothing}.`, "cancelled");
    const again = this.target(this.deps.service.store.get(task.id) ?? task, threadId);
    if (again.kind !== "auto" || again.policy.id !== policy.id)
      throw new TaskError(`${not}: ${again.kind === "refused" ? again.reason : `auto-ship is off for ${project.name} now`}, and ${nothing}.`, "auto_off", again.kind === "refused" ? again.hint : "Ask the owner for an explicit OK in this chat.");
  }

  /** The 30-second hold, in the flight. */
  private async hold(flight: Flight): Promise<void> {
    flight.phase = "hold";
    flight.until = new Date(Date.now() + holdMs).toISOString();
    this.deps.changed();
    try {
      await waitOut(holdMs, flight.signal);
    } catch {
      // live() says which: a kill switch, or the caller gave up.
    }
    flight.phase = "shipping";
    flight.until = null;
    this.deps.changed();
  }

  /**
   * boat_ship's auto path (push): null when the task's project doesn't ship
   * automatically. Right before the push, in this order, rechecking the policy
   * after each step: the review and heads (fetching the base), the checks the
   * plugin runs at the reviewed head, the 30-second hold, the review and heads
   * again. The push then sends exactly the reviewed commit onto exactly the
   * reviewed base, or nothing.
   */
  shipConsent(task: Task, threadId: string | null | undefined, signal?: AbortSignal): ShipConsent | null {
    const target = this.target(task, threadId);
    if (target.kind === "none" || task.delivery !== "push") return null;
    if (target.kind === "refused") return { ok: false, reason: target.reason, hint: target.hint };
    const first = this.reviewedPush(task);
    if (!first.ok) return { ok: false, reason: first.reason, hint: first.hint };
    const { project, policy } = target;
    const review = first.review;
    let flight: Flight | null = null;
    let submitted = false;
    let runs: CheckRun[] = [];
    /** Untouched checkouts whose base moved since the review, as the last head read saw them: they push nothing. */
    let untouched: UntouchedMove[] = [];
    /** One "shipped" entry (with Undo in Your move) per repo the push landed in. */
    const landed = (shipped: readonly ShippedRepo[]) => {
      const detail = untouchedDetail(untouched);
      for (const entry of shipped) {
        const head = review.heads.find((repo) => repo.path === entry.path);
        const repo = entry.path === task.repoPath ? task.repo : (task.extraRepos.find((extra) => extra.path === entry.path)?.repo ?? task.repo);
        this.log.add({
          projectId: project.id, kind: "shipped", by: "plugin", taskId: task.id, title: task.title, repo, baseBranch: entry.baseBranch,
          head: head?.head ?? entry.sha, base: head?.base ?? null, landedSha: entry.sha, reviewTaskId: review.reviewId, checks: checkStates(runs), policyId: policy.id, ref: policy.ref,
          ...(detail ? { detail } : {}),
        });
      }
      if (detail && shipped.length > 0) this.deps.warn(`auto-ship ${task.id}: ${detail}`);
    };
    const verify = async (current: Task, live: () => void) => {
      live();
      const now = this.reviewedPush(current);
      if (!now.ok || now.review.reviewId !== review.reviewId)
        throw new TaskError(`Not shipped: ${now.ok ? `a newer review (${now.review.reviewId}) replaced ${review.reviewId}` : now.reason}.`, "approval_stale", REREVIEW);
      const heads = await this.deps.service.readHeads(current, flight!.signal, { fetch: true, tree: true });
      live();
      if (!heads) throw new TaskError("Not shipped: Harbormaster couldn't fetch the base and read the task's commits in its sandbox. Try again.", "ship_check_failed");
      const checked = headCheck(review.reviewId, review.heads, heads, current);
      if (checked.why) throw new TaskError(`Not shipped: ${checked.why}.`, "approval_stale", checked.moved ? movedHint(checked.moved, "it ships automatically once that review approves the new head.") : REREVIEW);
      untouched = checked.untouched;
    };
    return {
      ok: true,
      approval: `automatically under the owner's auto-ship policy ${policy.id} for ${project.name} (independent review ${review.reviewId}; checks Harbormaster ran at the reviewed head)`,
      runsChecks: { by: "plugin" },
      beforeShip: async (current) => {
        const own = this.startFlight(project, current, signal);
        flight = own;
        // After every awaited step and last before the push: the policy, and the task still on the turn the ship started on.
        const live = (step = own.phase === "hold" ? "in auto-ship's hold" : own.phase === "checks" ? "while auto-ship's checks ran" : "right before the push") => {
          this.live(own, project, policy, current, threadId, "ship");
          this.deps.service.assertSameTurn(current, step);
        };
        try {
          await verify(current, live);
          // The checks, run by the plugin at exactly the commits it will push: the project's own the policy covers, or package.json's.
          const checked = await this.deps.service.runChecks(current, checkTargets(current, review.heads), policy.checks ?? null, own.signal);
          live();
          runs = checked.runs;
          if (!checked.ok) {
            this.failure(project, current, `Not shipped: ${checked.reason}.`, { reviewTaskId: review.reviewId, policyId: policy.id, head: review.heads[0]?.head ?? null, base: review.heads[0]?.base ?? null, checks: checkStates(checked.runs) });
            throw new TaskError(`Not shipped: ${checked.reason}.`, "checks_failed", "Have the task fix it (a follow-up), then request a new review; it ships automatically once that review approves and the checks pass.");
          }
          await this.hold(own);
          live("in auto-ship's hold");
          await verify(current, () => live());
          return {
            pin: pinOf(review.heads, untouched),
            // The last word, with nothing awaited before the push: the policy, the turn, and the review approval again.
            live: () => {
              live();
              const last = this.reviewedPush(this.deps.service.store.get(current.id) ?? current);
              if (!last.ok || last.review.reviewId !== review.reviewId)
                throw new TaskError(`Not shipped: ${last.ok ? `a newer review (${last.review.reviewId}) replaced ${review.reviewId}` : last.reason}, and nothing was pushed.`, "approval_stale", REREVIEW);
              if (!sameHeads(last.review.heads, review.heads))
                throw new TaskError("Not shipped: the approving review's head changed, and nothing was pushed.", "approval_stale", REREVIEW);
              submitted = true;
              this.endFlight(own);
            },
          };
        } catch (error) {
          this.endFlight(own);
          throw error;
        }
      },
      ran: (_evidence, shipped) => {
        if (flight) this.endFlight(flight);
        landed(shipped ?? []);
        this.deps.changed();
      },
      failed: (reason, shipped) => {
        if (flight) this.endFlight(flight);
        if (!submitted) return;
        // Repos that landed before a later one failed are automatic ships too: each gets its entry, and Undo.
        landed(shipped ?? []);
        this.failure(project, task, reason, { reviewTaskId: review.reviewId, policyId: policy.id, checks: checkStates(runs) });
      },
    };
  }

  /** A failure the owner should hear about: the audit says so, and a notice (the one per-item thing they see). */
  private failure(project: BoatProject, task: Task, reason: string, extra: Partial<AutoShipEntry>): void {
    this.log.add({ projectId: project.id, kind: "failed", by: "plugin", taskId: task.id, title: task.title, repo: task.repo, baseBranch: task.baseBranch, prUrl: task.prUrl, detail: reason.slice(0, 600), ...extra });
    void this.deps
      .notify({ title: `Auto-ship failed: ${task.title}`, body: reason.slice(0, 300), ...(task.orchestratorThreadId ? { threadId: task.orchestratorThreadId } : {}) })
      .catch((error: unknown) => this.deps.warn(`auto-ship notice: ${error instanceof Error ? error.message : String(error)}`));
    this.deps.changed();
  }

  /**
   * A ship that ran in the background (src/ship-jobs.ts) and didn't ship, or
   * that a plugin restart cut off: in Your move, with the same push notice a
   * failure here sends, unless its guard already logged this one (since
   * `since`, when the ship started). `by`: whose ship it was (plugin: the
   * auto-ship policy; chief: the owner's OK in the chief's chat; chat: the
   * owner's own OK in the task's chat, their tray or their Ship click). A
   * ship a kill switch stopped is logged "stopped" already, and not again.
   */
  shipFailed(task: Task, reason: string, by: "plugin" | "chief" | "chat", since: string): void {
    // A kill switch's stop is logged too ("stopped"): the owner did that, so it isn't a failure to tell them about.
    const logged = this.log.list({ kinds: ["failed", "stopped"], limit: 50 }).some((entry) => entry.taskId === task.id && entry.at >= since);
    if (logged) return;
    this.log.add({ projectId: task.boatProject ?? "", kind: "failed", by, taskId: task.id, title: task.title, repo: task.repo, baseBranch: task.baseBranch, prUrl: task.prUrl, detail: reason.slice(0, 600) });
    void this.deps
      .notify({ title: `${by === "plugin" ? "Auto-ship failed" : "Ship failed"}: ${task.title}`, body: reason.slice(0, 300), ...(task.orchestratorThreadId ? { threadId: task.orchestratorThreadId } : {}) })
      .catch((error: unknown) => this.deps.warn(`ship notice: ${error instanceof Error ? error.message : String(error)}`));
    this.deps.changed();
  }

  /**
   * A ship under the owner's own OK that landed (their OK in the task's chat,
   * a Team grant, their Ship click: src/ship-jobs.ts): one "shipped" entry
   * per repo, by chat, so Your move shows it as "Shipped with your OK" with
   * what landed, and Undo when the ship script said which base it went onto
   * (Undo reverts to it). `how`: where they OK'd it, as the row says it.
   */
  shippedWithOk(task: Task, shipped: readonly ShippedRepo[], how: string): void {
    for (const entry of shipped) {
      const repo = entry.path === task.repoPath ? task.repo : (task.extraRepos.find((extra) => extra.path === entry.path)?.repo ?? task.repo);
      this.log.add({
        projectId: task.boatProject ?? "", kind: "shipped", by: "chat", taskId: task.id, title: task.title, repo, baseBranch: entry.baseBranch,
        head: entry.sha, base: entry.base ?? null, landedSha: entry.sha, detail: how,
      });
    }
    if (shipped.length > 0) this.deps.changed();
  }

  /** The approving independent review of a pull request task, and the pull request head and base it recorded. */
  reviewedPullRequest(task: Task): { ok: true; review: ReviewedPullRequest } | { ok: false; reason: string; hint: string } {
    const latest = this.deps.service.store.latestEvent(task.id, "review")?.text ?? null;
    if (reviewState(latest) !== "approve") return { ok: false, reason: "the task's latest independent review hasn't approved it", hint: REREVIEW };
    const reviewId = /^Review (\S+): /.exec(latest!)?.[1] ?? "";
    const independent = this.independent(task, reviewId);
    if (independent !== null) return { ok: false, reason: independent, hint: REREVIEW };
    const event = this.deps.service.store.latestEvent(task.id, "review-head");
    let parsed: { reviewId?: string; pr?: ReviewedPullRequest["pr"] | null; reason?: string | null } = {};
    try {
      parsed = event ? JSON.parse(event.text) : {};
    } catch {
      parsed = {};
    }
    if (parsed.reviewId !== reviewId || !parsed.pr)
      return { ok: false, reason: `the approving review ${reviewId} recorded no pull request head${parsed.reason ? ` (${parsed.reason})` : ""}`, hint: REREVIEW };
    if (approvalOnHold(this.deps.service.store, task.id))
      return { ok: false, reason: `a turn runs on the task: review ${reviewId}'s approval counts again only once that turn ends with the approved commits unchanged`, hint: "Try again once the turn has ended." };
    return { ok: true, review: { reviewId, pr: parsed.pr } };
  }

  /**
   * boat_ship on a pull request task of an auto project: merge it at exactly
   * the head its independent review approved, once GitHub's checks on that
   * head passed and its branch rules allow it. The policy is rechecked after
   * every GitHub read and last with nothing awaited before the merge.
   */
  async merge(task: Task, threadId: string | null | undefined, signal?: AbortSignal): Promise<{ text: string; outcome: "merged" | "queued" }> {
    const target = this.target(task, threadId);
    if (target.kind === "none") throw new TaskError(`Task ${task.id} delivers through a pull request.`, "not_shippable", "Merge its pull request on GitHub, or ask the owner to use Merge on the overview.");
    if (target.kind === "refused") throw new TaskError(`Not merged: ${target.reason}.`, "approval_required", target.hint);
    if (task.status !== "idle" || !task.prUrl || !task.repo) throw new TaskError("Not merged: wait for the task's pull request to be ready.", "not_mergeable");
    const { project, policy } = target;
    const base = project.repos.find((entry) => entry.repo.toLowerCase() === task.repo!.toLowerCase())?.baseBranch ?? task.baseBranch;
    const first = this.reviewedPullRequest(task);
    if (!first.ok) throw new TaskError(`Not merged: ${first.reason}.`, "approval_stale", first.hint);
    const review = first.review;
    // Its "checks" phase: reading the pull request and GitHub's checks on it.
    const flight = this.startFlight(project, task, signal);
    const live = () => {
      this.live(flight, project, policy, task, threadId, "merge");
      this.deps.service.assertSameTurn(task, "while the merge was checked", "merge");
    };
    const verify = async (current: Task): Promise<PullRequestFacts> => {
      live();
      const now = this.reviewedPullRequest(current);
      if (!now.ok || now.review.reviewId !== review.reviewId) throw new TaskError(`Not merged: ${now.ok ? `a newer review (${now.review.reviewId}) replaced ${review.reviewId}` : now.reason}.`, "approval_stale", REREVIEW);
      let facts = await this.deps.github.pullRequest(current.repo!, current.prUrl!, flight.signal);
      live();
      let why = pullRequestMismatch(review, facts, base);
      // A task's draft pull request, once everything else checks out (conflicts, reviews, a merge method included): take it out of draft and read it again.
      if (why === null && facts.draft) {
        await this.deps.github.markReady(facts, flight.signal);
        live();
        facts = await this.deps.github.pullRequest(current.repo!, current.prUrl!, flight.signal);
        live();
        why = pullRequestMismatch(review, facts, base);
        if (why === null && facts.draft) why = "GitHub still shows it as a draft";
      }
      if (why) throw new TaskError(`Not merged: ${why}.`, why.includes("check") ? "checks_not_passing" : "approval_stale", hintFor(why, base));
      return facts;
    };
    let started = false;
    let facts: PullRequestFacts;
    let outcome: "merged" | "queued";
    try {
      await verify(task);
      await this.hold(flight);
      facts = await verify(this.deps.service.store.get(task.id) ?? task);
      const pinned = facts;
      // The caller's signal, not the kill switch's: once submitted, a merge isn't torn down halfway.
      outcome = await this.deps.merge(task.id, pinned, signal, async (current) => {
        const again = await verify(current);
        if (again.head !== pinned.head) throw new TaskError("Not merged: the pull request's head changed.", "approval_stale", REREVIEW);
        // The last word, called right before the merge request with nothing awaited in between.
        return () => {
          live();
          const last = this.reviewedPullRequest(this.deps.service.store.get(task.id) ?? task);
          if (!last.ok || last.review.reviewId !== review.reviewId || last.review.pr.head !== pinned.head || last.review.pr.base !== pinned.base)
            throw new TaskError(`Not merged: ${last.ok ? "the approving review or its head changed" : last.reason}, and nothing was merged.`, "approval_stale", REREVIEW);
          started = true;
          this.endFlight(flight);
        };
      }, `merged automatically after independent review ${review.reviewId};`);
    } catch (error) {
      if (started) this.failure(project, task, error instanceof Error ? error.message : String(error), { reviewTaskId: review.reviewId, policyId: policy.id });
      throw error;
    } finally {
      this.endFlight(flight);
    }
    const checks = facts.checks.map((check) => ({ name: check.name, state: check.state }));
    if (outcome === "queued") {
      this.failure(project, task, `GitHub queued the merge of PR #${facts.number}; it isn't confirmed yet. Check it on GitHub.`, { reviewTaskId: review.reviewId, policyId: policy.id, head: facts.head, base: facts.base, checks });
      return { outcome, text: `GitHub queued the merge of PR #${facts.number}; it isn't confirmed yet.` };
    }
    this.log.add({
      projectId: project.id, kind: "merged", by: "plugin", taskId: task.id, title: task.title, repo: task.repo, baseBranch: facts.baseBranch,
      head: facts.head, base: facts.base, prUrl: facts.url, reviewTaskId: review.reviewId, checks, policyId: policy.id, ref: policy.ref,
    });
    this.deps.changed();
    return { outcome, text: `Merged PR #${facts.number} into ${facts.baseBranch} automatically (independent review ${review.reviewId}; ${checks.length} check${checks.length === 1 ? "" : "s"} passed on ${shortSha(facts.head)}).` };
  }

  // ------------------------------------------------- the owner's OK in the chief's chat

  /**
   * A ship the owner approved in the chief's chat (docs/team/SPEC.md §5.13):
   * an automatic ship's checks, with the owner's words in place of a policy.
   * It's their explicit OK, as in the task's own chat, so it ships in any
   * project, with no hold and no kill switch. Right before the push, and
   * again after every awaited step: the approval is live; the task's latest
   * approving independent review is the one it names; the sandbox's head and
   * fetched base are the ones that review recorded and the approval is bound
   * to; and the checks the plugin runs itself at that head pass. The
   * approval is spent with nothing awaited between it and the push, which
   * sends exactly that commit, or nothing.
   */
  approvedShip(task: Task, work: ApprovedWork, signal?: AbortSignal): ShipConsent {
    const bound = work.subject;
    if (bound.kind !== "ship" || bound.taskId !== task.id) return { ok: false, reason: "the owner's approval in the chief's chat is for something else", hint: null };
    if (task.delivery !== "push") return { ok: false, reason: `${task.id} delivers through a pull request, which merges instead`, hint: null };
    /**
     * The checks it runs, now: the ones the owner's OK is bound to (their
     * hash), as they were when the owner wrote. Throws when they aren't.
     */
    const checksNow = (now: Task): readonly ProjectCheck[] | null => {
      const covered = this.checksCovered(now, work.writtenAt);
      if (!covered.ok) throw new TaskError(`Not shipped: ${covered.reason}, so the owner's OK doesn't cover the checks it would run now.`, "approval_stale", ASK_AGAIN);
      if (bound.checks === undefined || covered.hash !== bound.checks)
        throw new TaskError("Not shipped: the checks it would run aren't the ones the owner's OK in the chief's chat covered (they changed since it).", "approval_stale", ASK_AGAIN);
      return covered.checks;
    };
    /** The approval, the review and the checks, now; throws why not. */
    const still = (now: Task) => {
      const problem = work.problem();
      if (problem) throw new TaskError(`Not shipped: ${problem}.`, "approval_stale", ASK_AGAIN);
      const reviewed = this.reviewedPush(now);
      if (!reviewed.ok) throw new TaskError(`Not shipped: ${reviewed.reason}.`, "approval_stale", ASK_AGAIN);
      if (reviewed.review.reviewId !== bound.reviewId)
        throw new TaskError(`Not shipped: a newer review (${reviewed.review.reviewId}) replaced ${bound.reviewId}, the one the owner's OK covered.`, "approval_stale", ASK_AGAIN);
      if (!sameHeads(reviewed.review.heads, bound.heads))
        throw new TaskError("Not shipped: the approving review's head changed since the owner's OK.", "approval_stale", ASK_AGAIN);
      checksNow(now);
    };
    try {
      still(task);
    } catch (error) {
      const refused = error as TaskError;
      return { ok: false, reason: refused.message.replace(/^Not shipped: /, "").replace(/\.$/, ""), hint: refused.hint ?? null };
    }
    const project = task.boatProject ? this.deps.projects.get(task.boatProject) : null;
    let runs: CheckRun[] = [];
    let spent = false;
    /** Untouched checkouts whose base moved since the review, as the last head read saw them: they push nothing. */
    let untouched: UntouchedMove[] = [];
    /** One "shipped" entry (with Undo in Your move) per repo the push landed in. */
    const landed = (shipped: readonly ShippedRepo[]) => {
      const detail = untouchedDetail(untouched);
      for (const entry of shipped) {
        const head = bound.heads.find((repo) => repo.path === entry.path);
        const repo = entry.path === task.repoPath ? task.repo : (task.extraRepos.find((extra) => extra.path === entry.path)?.repo ?? task.repo);
        this.log.add({
          projectId: project?.id ?? task.boatProject ?? "", kind: "shipped", by: "chief", taskId: task.id, title: task.title, repo, baseBranch: entry.baseBranch,
          head: head?.head ?? entry.sha, base: head?.base ?? null, landedSha: entry.sha, reviewTaskId: bound.reviewId, checks: checkStates(runs), ref: work.id,
          ...(detail ? { detail } : {}),
        });
      }
      if (detail && shipped.length > 0) this.deps.warn(`approved ship ${task.id}: ${detail}`);
    };
    return {
      ok: true,
      approval: `by the owner in the chief's chat (${work.id}; independent review ${bound.reviewId}; checks Harbormaster ran at the reviewed head)`,
      runsChecks: { by: "chief" },
      approvalId: work.id,
      beforeShip: async (current) => {
        const verify = async () => {
          still(current);
          const heads = await this.deps.service.readHeads(current, signal, { fetch: true, tree: true });
          still(current);
          if (!heads) throw new TaskError("Not shipped: Harbormaster couldn't fetch the base and read the task's commits in its sandbox. Try again.", "ship_check_failed");
          const checked = headCheck(bound.reviewId, bound.heads, heads, current);
          if (checked.why) throw new TaskError(`Not shipped: ${checked.why}.`, "approval_stale", ASK_AGAIN);
          untouched = checked.untouched;
        };
        await verify();
        // The checks, run by the plugin at exactly the commits it will push: the ones the owner's OK covers.
        const checked = await this.deps.service.runChecks(current, checkTargets(current, bound.heads), checksNow(current), signal);
        // A change while they ran: what ran isn't what's covered now.
        checksNow(current);
        runs = checked.runs;
        if (!checked.ok) throw new TaskError(`Not shipped: ${checked.reason}.`, "checks_failed", `Have the task fix it (a follow-up) and request a new review. ${ASK_AGAIN}`);
        await verify();
        return {
          pin: pinOf(bound.heads, untouched),
          // The last word, with nothing awaited before the push: the checks are still the bound ones, and the
          // approval is spent, in one step.
          live: () => {
            still(this.deps.service.store.get(task.id) ?? current);
            work.spend();
            spent = true;
          },
        };
      },
      ran: (evidence, shipped) => {
        landed(shipped ?? []);
        work.settle(evidence);
        this.deps.changed();
      },
      failed: (reason, shipped) => {
        if (!spent) {
          work.settle(reason);
          return;
        }
        // Repos that landed before a later one failed: each gets its entry, and Undo.
        landed(shipped ?? []);
        this.approvedFailure(task, project?.id ?? task.boatProject ?? "", reason, { reviewTaskId: bound.reviewId, checks: checkStates(runs), ref: work.id });
        work.settle(`Failed after its use: ${reason}`);
      },
    };
  }

  /**
   * The checks a ship of this task the owner OKs in the chief's chat runs,
   * and their hash (what the OK binds to): the own checks of the projects on
   * the repos and base branches it lands on, and of its own project (or, with
   * none, package.json's), as they were when the owner wrote (`at`). Not ok
   * when that can't be told: its project is gone, one of them was added or
   * its checks changed after their words, or they don't agree.
   */
  checksCovered(task: Task, at: number): { ok: true; checks: readonly ProjectCheck[] | null; hash: string } | { ok: false; reason: string } {
    const own = task.boatProject ? this.deps.projects.get(task.boatProject) : null;
    if (task.boatProject && own === null) return { ok: false, reason: `its project ${task.boatProject} is gone` };
    const lands = [[task.repo, task.baseBranch], ...task.extraRepos.map((extra) => [extra.repo, extra.baseBranch])].filter((pair): pair is [string, string] => pair[0] !== null && pair[1] !== null);
    const covering = this.deps.projects.list().filter((project) => project.repos.some((entry) => lands.some(([repo, base]) => entry.repo.toLowerCase() === repo.toLowerCase() && entry.baseBranch === base)));
    const projects = [...(own ? [own] : []), ...covering.filter((project) => project.id !== own?.id)];
    const after = (when: string | undefined) => when !== undefined && !(Date.parse(when) < at);
    for (const project of projects) {
      if (after(project.createdAt)) return { ok: false, reason: `${project.name} was added after the owner's OK in the chief's chat` };
      if (after(project.checksAt)) return { ok: false, reason: `${project.name}'s checks changed after the owner's OK in the chief's chat` };
    }
    // Projects on the same repo and base that disagree: no one of their checks gates the base for the others.
    if (projects.some((project) => !sameChecks(project.checks, projects[0]!.checks)))
      return { ok: false, reason: `${projects.map((project) => project.name).join(" and ")} land on the same base branch with different checks` };
    const checks = projects[0]?.checks?.length ? projects[0].checks : null;
    return { ok: true, checks, hash: checksHash(checks) };
  }

  /**
   * A pull request the owner approved in the chief's chat: merged at exactly
   * the head its approving independent review recorded, once every check
   * GitHub reports on that head passed and its branch rules allow it, with no
   * hold (their explicit OK). Rechecked after every GitHub read and last,
   * inside the merge's own guard, where the approval is spent.
   */
  async approvedMerge(task: Task, work: ApprovedWork, signal?: AbortSignal): Promise<{ text: string; outcome: "merged" | "queued" }> {
    const bound = work.subject;
    if (bound.kind !== "merge" || bound.taskId !== task.id) throw new TaskError("Not merged: the owner's approval in the chief's chat is for something else.", "approval_required");
    if (task.status !== "idle" || !task.prUrl || !task.repo) throw new TaskError("Not merged: wait for the task's pull request to be ready.", "not_mergeable");
    const base = task.baseBranch;
    const still = (now: Task) => {
      this.deps.service.assertSameTurn(task, "while the merge was checked", "merge");
      const problem = work.problem();
      if (problem) throw new TaskError(`Not merged: ${problem}.`, "approval_stale", ASK_AGAIN);
      const reviewed = this.reviewedPullRequest(now);
      if (!reviewed.ok) throw new TaskError(`Not merged: ${reviewed.reason}.`, "approval_stale", ASK_AGAIN);
      if (reviewed.review.reviewId !== bound.reviewId || reviewed.review.pr.head !== bound.head || reviewed.review.pr.base !== bound.base)
        throw new TaskError(`Not merged: a newer review (${reviewed.review.reviewId}) replaced ${bound.reviewId}, the one the owner's OK covered.`, "approval_stale", ASK_AGAIN);
      return reviewed.review;
    };
    const verify = async (current: Task): Promise<PullRequestFacts> => {
      const review = still(current);
      let facts = await this.deps.github.pullRequest(current.repo!, current.prUrl!, signal);
      still(current);
      let why = pullRequestMismatch(review, facts, base);
      if (why === null && facts.draft) {
        await this.deps.github.markReady(facts, signal);
        facts = await this.deps.github.pullRequest(current.repo!, current.prUrl!, signal);
        still(current);
        why = pullRequestMismatch(review, facts, base);
        if (why === null && facts.draft) why = "GitHub still shows it as a draft";
      }
      if (why) throw new TaskError(`Not merged: ${why}.`, why.includes("check") ? "checks_not_passing" : "approval_stale", hintFor(why, base));
      return facts;
    };
    let started = false;
    let facts: PullRequestFacts;
    let outcome: "merged" | "queued";
    try {
      facts = await verify(task);
      const pinned = facts;
      outcome = await this.deps.merge(task.id, pinned, signal, async (current) => {
        const again = await verify(current);
        if (again.head !== pinned.head) throw new TaskError("Not merged: the pull request's head changed.", "approval_stale", ASK_AGAIN);
        // The last word, called right before the merge request with nothing awaited in between:
        // the final consent gate and the spend (ApprovedWork.spend).
        return () => {
          still(this.deps.service.store.get(task.id) ?? task);
          work.spend();
          started = true;
        };
      }, `merged with the owner's OK in the chief's chat (${work.id}) after independent review ${bound.reviewId};`);
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      if (started) this.approvedFailure(task, task.boatProject ?? "", reason, { reviewTaskId: bound.reviewId, ref: work.id });
      work.settle(started ? `Failed after its use: ${reason}` : reason);
      throw error;
    }
    const checks = facts.checks.map((check) => ({ name: check.name, state: check.state }));
    if (outcome === "queued") {
      const queued = `GitHub queued the merge of PR #${facts.number}; it isn't confirmed yet.`;
      this.approvedFailure(task, task.boatProject ?? "", `${queued} Check it on GitHub.`, { reviewTaskId: bound.reviewId, head: facts.head, base: facts.base, checks, ref: work.id });
      work.settle(queued);
      return { outcome, text: queued };
    }
    this.log.add({
      projectId: task.boatProject ?? "", kind: "merged", by: "chief", taskId: task.id, title: task.title, repo: task.repo, baseBranch: facts.baseBranch,
      head: facts.head, base: facts.base, prUrl: facts.url, reviewTaskId: bound.reviewId, checks, ref: work.id,
    });
    const text = `Merged PR #${facts.number} into ${facts.baseBranch} (independent review ${bound.reviewId}; ${checks.length} check${checks.length === 1 ? "" : "s"} passed on ${shortSha(facts.head)}).`;
    work.settle(text);
    this.deps.changed();
    return { outcome, text };
  }

  /** An approved ship or merge that failed after it spent its approval: the audit says so, and a notice. */
  private approvedFailure(task: Task, projectId: string, reason: string, extra: Partial<AutoShipEntry>): void {
    this.log.add({ projectId, kind: "failed", by: "chief", taskId: task.id, title: task.title, repo: task.repo, baseBranch: task.baseBranch, prUrl: task.prUrl, detail: reason.slice(0, 600), ...extra });
    void this.deps
      .notify({ title: `Ship failed: ${task.title}`, body: reason.slice(0, 300), ...(task.orchestratorThreadId ? { threadId: task.orchestratorThreadId } : {}) })
      .catch((error: unknown) => this.deps.warn(`ship notice: ${error instanceof Error ? error.message : String(error)}`));
    this.deps.changed();
  }

  // ---------------------------------------------------------------- Undo

  /**
   * The owner's Undo of one automatic ship or merge. A push: a revert commit
   * on the base branch (a fast-forward, never forced) when the base is still
   * where the ship left it, else a pull request with that revert. A merge: a
   * revert pull request. Nothing is ever force-pushed or deleted.
   */
  async undo(entryId: string, consent: OwnerConsent, signal?: AbortSignal): Promise<AutoShipEntry> {
    assertOwnerConsent(consent, { kind: "undo", auditId: entryId });
    const entry = this.log.get(entryId);
    if (entry === null || (entry.kind !== "shipped" && entry.kind !== "merged")) throw new TaskError("There's no automatic ship to undo here.", "not_found");
    if (entry.undoneAt !== null) throw new TaskError(`Already undone: ${entry.undoRef}.`, "already_undone");
    if (!entry.repo || !entry.baseBranch) throw new TaskError("This entry doesn't say where it shipped.", "not_undoable");
    const repo = entry.repo;
    const api = this.deps.github.api;
    try {
      let ref: string;
      if (entry.kind === "merged") {
        if (!entry.prUrl) throw new Error("This merge has no pull request link.");
        const number = Number(/\/pull\/(\d+)$/.exec(entry.prUrl)?.[1] ?? NaN);
        const [owner, name] = repo.split("/");
        const found = (await api(["graphql", "-f", "query=query($owner:String!,$name:String!,$number:Int!){repository(owner:$owner,name:$name){pullRequest(number:$number){id}}}", "-f", `owner=${owner}`, "-f", `name=${name}`, "-F", `number=${number}`], signal)) as { data?: { repository?: { pullRequest?: { id?: string } } } };
        const id = found.data?.repository?.pullRequest?.id;
        if (!id) throw new Error("GitHub couldn't find the merged pull request.");
        const reverted = (await api(["graphql", "-f", "query=mutation($id:ID!,$title:String!,$body:String!){revertPullRequest(input:{pullRequestId:$id,title:$title,body:$body}){revertPullRequest{url}}}", "-f", `id=${id}`, "-f", `title=Revert "${entry.title ?? "auto-merged work"}"`, "-f", `body=${undoBody(entry)}`], signal)) as { data?: { revertPullRequest?: { revertPullRequest?: { url?: string } } } };
        ref = reverted.data?.revertPullRequest?.revertPullRequest?.url ?? "";
        if (!ref) throw new Error("GitHub didn't open the revert pull request.");
      } else {
        if (!entry.landedSha || !entry.base) throw new Error("This ship has no recorded base or head.");
        const before = (await api([`repos/${repo}/git/commits/${entry.base}`], signal)) as { tree?: { sha?: string } };
        if (!before.tree?.sha) throw new Error("GitHub couldn't read the base the ship went onto.");
        const revert = (await api(["-X", "POST", `repos/${repo}/git/commits`, "-f", `message=Revert "${entry.title ?? "auto-shipped work"}"\n\n${undoBody(entry)}`, "-f", `tree=${before.tree.sha}`, "-f", `parents[]=${entry.landedSha}`], signal)) as { sha?: string };
        if (!revert.sha) throw new Error("GitHub didn't make the revert commit.");
        const current = (await api([`repos/${repo}/git/ref/heads/${entry.baseBranch}`], signal)) as { object?: { sha?: string } };
        let direct = false;
        if (current.object?.sha === entry.landedSha) {
          // Still where the ship left it: a fast-forward to the revert (branch rules apply).
          direct = await api(["-X", "PATCH", `repos/${repo}/git/refs/heads/${entry.baseBranch}`, "-f", `sha=${revert.sha}`, "-F", "force=false"], signal).then(() => true, () => false);
        }
        if (direct) ref = revert.sha;
        else {
          // The base moved on (or its rules want a pull request): the revert on a branch of its own, as a pull request.
          const branch = `boat/undo-${shortSha(entry.landedSha)}`;
          await api(["-X", "POST", `repos/${repo}/git/refs`, "-f", `ref=refs/heads/${branch}`, "-f", `sha=${revert.sha}`], signal);
          const pr = (await api(["-X", "POST", `repos/${repo}/pulls`, "-f", `title=Revert "${entry.title ?? "auto-shipped work"}"`, "-f", `head=${branch}`, "-f", `base=${entry.baseBranch}`, "-f", `body=${undoBody(entry)}`], signal)) as { html_url?: string };
          if (!pr.html_url) throw new Error("GitHub didn't open the revert pull request.");
          ref = pr.html_url;
        }
      }
      const done = this.log.undone(entry.id, ref);
      this.log.add({ projectId: entry.projectId, kind: "undone", by: "settings", taskId: entry.taskId, title: entry.title, repo, baseBranch: entry.baseBranch, head: entry.head, base: entry.base, prUrl: entry.prUrl, ref: consent.id, undoRef: ref, detail: ref.startsWith("https://") ? `Opened ${ref}; merge it to finish the undo` : `Reverted on ${entry.baseBranch} (${shortSha(ref)})` });
      this.deps.changed();
      return done;
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      this.log.add({ projectId: entry.projectId, kind: "undo-failed", by: "settings", taskId: entry.taskId, title: entry.title, repo, baseBranch: entry.baseBranch, ref: consent.id, detail: reason.slice(0, 600) });
      this.deps.changed();
      throw new TaskError(`Couldn't undo it: ${reason}`, "undo_failed");
    }
  }
}

/**
 * The auto project a task ships through, or null: every project with the
 * task's repo and base ships automatically (the stricter one wins), and the
 * task belongs to one of them.
 */
export function autoProjectFor(projects: readonly BoatProject[], task: Pick<Task, "repo" | "baseBranch" | "role" | "boatProject">): BoatProject | null {
  if (task.repo === null || task.baseBranch === null || task.role === "review") return null;
  const repo = task.repo.toLowerCase();
  const owners = projects.filter((project) => project.repos.some((entry) => entry.repo.toLowerCase() === repo && entry.baseBranch === task.baseBranch));
  if (owners.length === 0 || owners.some((project) => project.delivery !== "auto" || !project.autoShip || !covers(project.autoShip, project))) return null;
  return owners.find((entry) => entry.id === task.boatProject) ?? null;
}

/** A project's own checks for a notice: each name with its repo and command, kept short. */
function describeChecks(checks: readonly ProjectCheck[]): string {
  const text = checks.map((check) => `${checkLabel(check)} (${check.command.length > 80 ? `${check.command.slice(0, 79)}…` : check.command})`).join(", ");
  return text.length > 300 ? `${text.slice(0, 299)}…` : text;
}

/**
 * The checkouts a ship's checks run in: each reviewed head, the base it
 * lands on (a repo whose commit has no package.json runs none only when
 * that base has none either), and the repo checked out there (the task's
 * own, or one of its extra repos), so the project's checks that name a repo
 * run only in its checkout.
 */
export function checkTargets(task: Pick<Task, "repo" | "repoPath" | "extraRepos">, heads: readonly Pick<RepoHead, "path" | "head" | "base">[]): CheckTarget[] {
  return heads.map(({ path, head, base }) => ({ path, head, base, repo: path === task.repoPath ? task.repo : (task.extraRepos.find((extra) => extra.path === path)?.repo ?? null) }));
}

/** Which checks a project's ships run (those the plugin checks itself), for a notice. */
function checksLine(checks: readonly ProjectCheck[] | null | undefined, now = false): string {
  const scoped = checks?.some((check) => check.repo !== undefined) ? "; in a repo they don't name, the approved commit's package.json scripts (none without one)" : "";
  return `Its checks are ${now ? "now " : ""}${checks?.length ? `the project's own: ${describeChecks(checks)}${scoped}` : "the approved commit's package.json scripts (test, typecheck, build)"}.`;
}

function undoBody(entry: AutoShipEntry): string {
  return `Undoes ${entry.kind === "merged" ? `the automatic merge of ${entry.prUrl}` : `the automatic ship of ${entry.head ? shortSha(entry.head) : "a task"} to ${entry.baseBranch}`} (Harbormaster task ${entry.taskId ?? "?"}, reviewed by ${entry.reviewTaskId ?? "?"}), at the owner's request.`;
}

/**
 * A checkout of the task, as the ship gate names it: the repo it was cloned
 * from (owner/name, as the task records it: never a remote URL, which can
 * carry a token), else its folder's name; the branch it lands on; and whether
 * it's the task's own repo (the one it ships).
 */
export interface Checkout { path: string; name: string; baseBranch: string | null; own: boolean }

export function checkoutOf(task: Pick<Task, "repo" | "repoPath" | "baseBranch" | "extraRepos">, path: string): Checkout {
  const folder = path.replace(/\/+$/, "").split("/").at(-1) || path;
  if (path === task.repoPath) return { path, name: task.repo ?? folder, baseBranch: task.baseBranch, own: true };
  const extra = task.extraRepos.find((entry) => entry.path === path);
  return { path, name: extra?.repo || folder, baseBranch: extra?.baseBranch ?? null, own: false };
}

/** A base that moved since the review without refusing the ship: the checkout's, why, and a short note for the ship's record. */
export interface UntouchedMove { path: string; note: string }

export interface HeadCheck {
  /** Why the heads read now aren't the reviewed ones; null if they are. */
  why: string | null;
  /** The checkout whose base moved, when that's why. */
  moved: Checkout | null;
  /** Checkouts the task didn't change whose base moved since the review (they push nothing: ShipPin.untouched). */
  untouched: UntouchedMove[];
}

/**
 * The heads read now against the reviewed ones: head and branch in every
 * checkout, then each base. A moved base refuses for the task's own repo
 * (the one it ships), and for every checkout the task changed: commits on
 * top of its base (when reviewed, or now) or uncommitted or untracked files
 * now. A checkout whose state can't be told (no tree state in `now`, or one
 * the task doesn't list) counts as changed. An untouched checkout of another
 * repo pushes nothing, so its base moving (a release commit, say) doesn't
 * refuse: it's in `untouched`, with a note for the ship's record.
 */
export function headCheck(reviewId: string, reviewed: readonly RepoHead[], now: readonly HeadRead[], task: Pick<Task, "repo" | "repoPath" | "baseBranch" | "extraRepos">): HeadCheck {
  if (!sameHeads(reviewed, now)) return { why: `the task's commits aren't the ones review ${reviewId} approved (${headChange(reviewed, now)})`, moved: null, untouched: [] };
  const untouched: UntouchedMove[] = [];
  for (const repo of reviewed) {
    const current = now.find((other) => other.path === repo.path)!;
    if (current.base === repo.base) continue;
    const checkout = checkoutOf(task, repo.path);
    const moved = `${checkout.name} ${checkout.baseBranch ?? "base"} moved since review ${reviewId} (reviewed on ${shortSha(repo.base)}, now ${shortSha(current.base)})`;
    const known = checkout.own || task.extraRepos.some((entry) => entry.path === repo.path);
    // Commits on top of its base, when reviewed or now: a count it doesn't have (an older record, say) counts as some.
    const ahead = (commits: unknown) => !Number.isSafeInteger(commits) || (commits as number) > 0;
    const changed = checkout.own || !known || ahead(repo.commits) || ahead(current.commits) || current.dirty !== false;
    if (changed) return { why: moved, moved: checkout, untouched: [] };
    untouched.push({ path: repo.path, note: `${moved}; the task didn't change ${checkout.name}, so it didn't block the ship` });
  }
  return { why: null, moved: null, untouched };
}

/** What a refusal over a moved base tells the task to do: rebase the repo that moved (named when it isn't the task's own). */
function movedHint(moved: Checkout, after: string): string {
  return `Have the task rebase ${moved.own ? "" : `${moved.name} `}onto the latest ${moved.baseBranch ?? "base"}, then request a new review; ${after}`;
}

/**
 * The pinned push: each reviewed head onto its reviewed base, except an
 * untouched checkout whose base moved, which pushes nothing (ShipPin.untouched).
 */
function pinOf(heads: readonly Pick<RepoHead, "path" | "head" | "base">[], untouched: readonly UntouchedMove[]): ShipPin[] {
  return heads.map((repo) => ({ path: repo.path, head: repo.head, base: repo.base, ...(untouched.some((entry) => entry.path === repo.path) ? { untouched: true as const } : {}) }));
}

/** The ship's record of untouched checkouts whose base moved, one sentence each; null for none. */
function untouchedDetail(untouched: readonly UntouchedMove[]): string | null {
  if (untouched.length === 0) return null;
  // Each starts with the repo's name, as it's spelled (never capitalized).
  const text = untouched.map((entry) => `${entry.note}.`).join(" ");
  return text.length > 600 ? `${text.slice(0, 599)}…` : text;
}

const GREEN = ["SUCCESS", "NEUTRAL", "SKIPPED"];

/**
 * Why this pull request can't merge automatically now; null if it can. A
 * draft gets every check that doesn't need it out of draft first (conflicts,
 * requested changes, required reviews, a merge method), so it's only marked
 * ready when nothing else stands in the way; the caller then reads it again
 * for GitHub's merge state.
 */
export function pullRequestMismatch(review: ReviewedPullRequest, facts: PullRequestFacts, base: string | null): string | null {
  if (facts.state !== "OPEN") return `the pull request is ${facts.state.toLowerCase()}`;
  if (base !== null && facts.baseBranch !== base) return `it targets ${facts.baseBranch}, not ${base}: auto merges only into the project's base branch`;
  if (facts.head !== review.pr.head) return `its head isn't the one review ${review.reviewId} approved (approved ${shortSha(review.pr.head)}, now ${shortSha(facts.head)})`;
  if (facts.base !== review.pr.base) return `${facts.repo} ${facts.baseBranch} moved since review ${review.reviewId} (reviewed on ${shortSha(review.pr.base)}, now ${shortSha(facts.base)})`;
  if (facts.checksTruncated) return "it has more checks than Harbormaster can read, so it can't verify them all";
  if (facts.checks.length === 0) return `GitHub has no checks for ${shortSha(facts.head)}; auto merges only after its checks pass`;
  const red = facts.checks.filter((check) => !GREEN.includes(check.state));
  if (red.length > 0) return `its checks on ${shortSha(facts.head)} didn't all pass (${red.slice(0, 5).map((check) => `${check.name}: ${check.state.toLowerCase()}`).join(", ")}${red.length > 5 ? ` and ${red.length - 5} more` : ""})`;
  if (facts.mergeable !== "MERGEABLE") return `GitHub says it can't merge cleanly (${facts.mergeable.toLowerCase()})`;
  if (["CHANGES_REQUESTED", "REVIEW_REQUIRED"].includes(facts.reviewDecision)) return `GitHub's required reviews aren't met (${facts.reviewDecision.toLowerCase().replace("_", " ")})`;
  if (facts.mergeMethod === null) return "the repository has no merge method enabled";
  if (facts.draft) return null;
  if (facts.mergeState !== "CLEAN") return `GitHub's branch rules don't allow the merge yet (${facts.mergeState.toLowerCase()})`;
  return null;
}

function hintFor(why: string, base: string | null): string {
  if (why.includes("moved")) return `Have the task update its branch onto the latest ${base ?? "base"}, then request a new review; it merges automatically once that review approves the new head.`;
  if (why.includes("head isn't")) return REREVIEW;
  if (why.includes("check")) return "Wait for the checks to finish, or have the task fix them and request a new review.";
  return "Tell the owner what GitHub says; auto never overrides branch rules or required reviews.";
}
