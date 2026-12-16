// Auto delivery (docs/team/SPEC.md §5.12). A project the owner set to ship
// automatically ships its tasks (or merges their pull requests) without a
// per-item OK, but only when the plugin verifies, right before the push or
// merge, that an independent review task approved exactly this head on
// exactly this base and that the checks passed. The trust model: the review
// task's verdict, plus the head, base and checks the plugin reads itself.
//
// The owner's standing policy is made only through the owner's channels: the
// Project settings switch (a UI handler, src/owner-consent.ts) and the owner's
// own words in the project's orchestrator chat (ownerWords below, for
// boat_delivery_policy). Both hand turnOn a proof minted in those two places
// only. Turning it off, pausing a project and pausing every project are
// stricter, so anyone may. Hard limits stay whatever the policy says: base
// branches only, the project's repos only, no force-push, no branch deletion,
// GitHub's branch rules and required reviews, and the owner-only actions
// (discard, paid starts, the largest sandboxes) never consult this.
import { randomUUID } from "node:crypto";
import type Database from "better-sqlite3";
import type { AutoPolicy, OwnerConsent } from "../contract-consent.ts";
import { autoSettingsPath, autoShipEntrySchema, type AutoShipEntry, type AutoShipProject, type AutoShipState } from "../contract-auto.ts";
import type { PullRequestFacts } from "../contract-merge.ts";
import type { RepoHead } from "../contract-team.ts";
import { assertOwnerConsent } from "./owner-consent.ts";
import { landing, type BoatProject, type ProjectStore } from "./projects.ts";
import { sameHeads, shortSha } from "./review-heads.ts";
import { TaskError, type BoatService } from "./service.ts";
import type { Task } from "./store.ts";
export { AUTO_SHIP_MIGRATIONS } from "./store.ts";
import { headChange, reviewedHeads, waitOut, type ShipConsent } from "./team/consent.ts";
import { reviewState } from "./board.ts";
import type { TurnOrigin } from "./turn-origins.ts";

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

  pausedAll(): string | null {
    const row = this.db().prepare(`SELECT value FROM auto_ship_state WHERE key = 'pausedAll'`).get() as Row | undefined;
    return row === undefined ? null : String(row.value);
  }

  setPausedAll(at: string | null): void {
    if (at === null) this.db().prepare(`DELETE FROM auto_ship_state WHERE key = 'pausedAll'`).run();
    else this.db().prepare(`INSERT INTO auto_ship_state (key, value) VALUES ('pausedAll', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`).run(at);
  }
}

/** The owner's words in a project's orchestrator chat, checked by ownerWords: the only other proof turnOn takes. */
export interface OwnerWords {
  readonly projectId: string;
  readonly threadId: string;
  readonly messageId: string;
  readonly quote: string;
}
const spoken = new WeakSet<object>();

/** What a refusal tells the orchestrator to do next. */
const REREVIEW = "Request a new independent review of these exact commits (boat_review); it ships automatically once that review approves them, with no OK from the owner.";

type Target =
  | { kind: "none" }
  | { kind: "refused"; reason: string; hint: string }
  | { kind: "auto"; project: BoatProject; policy: AutoPolicy };

interface ReviewedPush { reviewId: string; heads: RepoHead[]; checks: { name: string; state: string }[] }
interface ReviewedPullRequest { reviewId: string; pr: { url: string; head: string; base: string; baseBranch: string } }

export interface AutoShipDeps {
  db: () => Database.Database;
  projects: ProjectStore;
  service: Pick<BoatService, "store" | "readHeads">;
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
  merge(id: string, facts: PullRequestFacts, signal: AbortSignal | undefined, guard: (task: Task) => Promise<void>, approval: string): Promise<"merged" | "queued">;
}

interface Held { projectId: string; taskId: string; title: string; until: string; controller: AbortController }

export class AutoShip {
  readonly log: AutoShipLog;
  private readonly held = new Map<string, Held>();

  private readonly deps: AutoShipDeps;

  constructor(deps: AutoShipDeps) {
    this.deps = deps;
    this.log = new AutoShipLog(deps.db);
  }

  // ---------------------------------------------------------------- the policy

  /** off, starting (its hold), on, or paused (this project or Pause all). */
  stateOf(project: BoatProject, now = Date.now()): AutoShipProject["state"] {
    const policy = project.delivery === "auto" ? project.autoShip : null;
    if (!policy) return "off";
    if (policy.pausedAt !== null || this.log.pausedAll() !== null) return "paused";
    return Date.parse(policy.effectiveAt) > now ? "starting" : "on";
  }

  project(project: BoatProject): AutoShipProject {
    return {
      projectId: project.id,
      name: project.name,
      baseBranch: project.repos[0]?.baseBranch ?? "main",
      landing: landing(project),
      policy: project.delivery === "auto" ? (project.autoShip ?? null) : null,
      state: this.stateOf(project),
      held: [...this.held.values()].filter((held) => held.projectId === project.id).map(({ controller: _c, ...rest }) => rest),
    };
  }

  state(projectId?: string): AutoShipState {
    const projects = this.deps.projects.list().filter((project) => projectId === undefined || project.id === projectId);
    return {
      pausedAll: this.log.pausedAll(),
      holdSeconds: Math.round(holdMs / 1000),
      projects: projects.map((project) => this.project(project)),
      entries: this.log.list({ ...(projectId ? { projectId } : {}), limit: 50 }),
    };
  }

  /** The Project settings switch: the owner's tap, its consent record minted by the UI handler. */
  enableFromSettings(projectId: string, consent: OwnerConsent): AutoShipProject {
    assertOwnerConsent(consent, { kind: "policy", projectId, mode: "auto" });
    return this.turnOn(projectId, { source: "settings", ref: consent.id, threadId: null, quote: null }, "on");
  }

  /** The owner's words in the project's orchestrator chat (boat_delivery_policy), checked by ownerWords. */
  enableFromChat(words: OwnerWords): AutoShipProject {
    if (!spoken.has(words)) throw new Error("Only the owner's own words in this project's orchestrator chat turn auto-ship on.");
    spoken.delete(words);
    return this.turnOn(words.projectId, { source: "chat", ref: words.messageId, threadId: words.threadId, quote: words.quote }, "on");
  }

  /** On again after a pause: the owner's tap, and a new 30-second hold. */
  resume(projectId: string, consent: OwnerConsent): AutoShipProject {
    assertOwnerConsent(consent, { kind: "policy", projectId, mode: "auto" });
    return this.turnOn(projectId, { source: "settings", ref: consent.id, threadId: null, quote: null }, "resumed");
  }

  private turnOn(projectId: string, from: Pick<AutoPolicy, "source" | "ref" | "threadId" | "quote">, kind: "on" | "resumed"): AutoShipProject {
    const project = this.deps.projects.get(projectId);
    if (project === null) throw new TaskError(`There is no project ${projectId}.`, "not_found");
    const now = Date.now();
    const policy: AutoPolicy = {
      id: `pol_${randomUUID().replaceAll("-", "").slice(0, 16)}`,
      kind: "policy",
      projectId,
      mode: "auto",
      ...from,
      at: new Date(now).toISOString(),
      effectiveAt: new Date(now + holdMs).toISOString(),
      pausedAt: null,
      landing: landing(project),
    };
    const saved = this.deps.projects.setAutoPolicy(projectId, policy);
    this.log.add({ projectId, kind, by: from.source, policyId: policy.id, ref: from.ref, detail: from.quote ? `“${from.quote.slice(0, 200)}”` : null });
    const seconds = Math.round(holdMs / 1000);
    void this.deps
      .notify({
        title: `Auto-ship turned on for ${project.name}`,
        body: `It starts in ${seconds} s: ${project.name}'s work then ${policy.landing === "pr" ? "merges" : "ships to its base branch"} after an independent review approves it and its checks pass. Cancel or pause it in ${autoSettingsPath(project.name)}.`,
        ...(from.threadId ? { threadId: from.threadId } : {}),
      })
      .catch((error: unknown) => this.deps.warn(`auto-ship notice: ${error instanceof Error ? error.message : String(error)}`));
    this.deps.changed();
    return this.project(saved);
  }

  /** Back to per-item OKs: anyone (it's stricter), also Cancel during the hold. Stops held ships. */
  turnOff(projectId: string, by: AutoShipEntry["by"]): AutoShipProject {
    const project = this.deps.projects.get(projectId);
    if (project === null) throw new TaskError(`There is no project ${projectId}.`, "not_found");
    this.stop(projectId);
    if (project.delivery !== "auto") return this.project(project);
    const saved = this.deps.projects.setAutoPolicy(projectId, null);
    this.log.add({ projectId, kind: "off", by, policyId: project.autoShip?.id ?? null });
    this.deps.changed();
    return this.project(saved);
  }

  /** This project's kill switch: anyone, instant, held ships included. */
  pause(projectId: string, by: AutoShipEntry["by"]): AutoShipProject {
    const project = this.deps.projects.get(projectId);
    if (project === null) throw new TaskError(`There is no project ${projectId}.`, "not_found");
    this.stop(projectId);
    const policy = project.delivery === "auto" ? project.autoShip : null;
    if (!policy || policy.pausedAt !== null) return this.project(project);
    const saved = this.deps.projects.setAutoPolicy(projectId, { ...policy, pausedAt: new Date().toISOString() });
    this.log.add({ projectId, kind: "paused", by, policyId: policy.id });
    this.deps.changed();
    return this.project(saved);
  }

  /** Every project's kill switch: anyone, instant. */
  pauseAll(by: AutoShipEntry["by"]): string {
    this.stop(null);
    const already = this.log.pausedAll();
    if (already !== null) return already;
    const at = new Date().toISOString();
    this.log.setPausedAll(at);
    this.log.add({ projectId: "*", kind: "paused-all", by });
    this.deps.changed();
    return at;
  }

  /** The owner's tap. */
  resumeAll(consent: OwnerConsent): null {
    assertOwnerConsent(consent, { kind: "policy", projectId: "*", mode: "auto" });
    if (this.log.pausedAll() === null) return null;
    this.log.setPausedAll(null);
    this.log.add({ projectId: "*", kind: "resumed-all", by: "settings", ref: consent.id });
    this.deps.changed();
    return null;
  }

  /** Abort the held ships of a project (null: all). */
  private stop(projectId: string | null): void {
    for (const held of this.held.values()) if (projectId === null || held.projectId === projectId) held.controller.abort();
  }

  /**
   * The owner's words in this chat, for boat_delivery_policy: the current
   * turn was started by the owner (bb's dispatch record: initiator user, no
   * sending thread), so never a relay, another chat's message, an agent's
   * turn or a tool result; `quote` is verbatim in that turn and in the
   * latest user message of the chat, which isn't a relay label; it names
   * auto-ship; and the chat is the orchestrator of this project.
   */
  ownerWords(input: { threadId: string; projectId: string; quote: string; origin: TurnOrigin | undefined; latest: { id?: string; preview?: string } | undefined }): { ok: true; words: OwnerWords } | { ok: false; reason: string } {
    const orchestrator = this.deps.service.store.orchestrators().find((entry) => entry.threadId === input.threadId);
    if (!orchestrator || orchestrator.projectId !== input.projectId)
      return { ok: false, reason: "Only this project's own orchestrator chat can turn its auto-ship on, and this chat isn't it" };
    const origin = input.origin;
    if (origin?.initiator !== "user" || origin.senderThreadId !== null)
      return { ok: false, reason: "Only the owner's own message in this chat turns auto-ship on, and this turn wasn't started by them (a relayed message, another chat's message, an agent or a tool result never counts)" };
    const quote = input.quote.trim();
    const relay = /^\s*\[(team|boat|bb message)/i;
    if (quote.length < 4 || !/\bauto|automatic/i.test(quote))
      return { ok: false, reason: "Quote the owner's own words that ask for it (they name it: auto-ship, auto or automatically)" };
    const latest = input.latest;
    if (!origin.input.includes(quote) || relay.test(origin.input) || !latest?.preview?.includes(quote) || relay.test(latest.preview) || !latest.id)
      return { ok: false, reason: "Quote the owner's words verbatim from their latest message in this chat" };
    const words: OwnerWords = Object.freeze({ projectId: input.projectId, threadId: input.threadId, messageId: latest.id, quote });
    spoken.add(words);
    return { ok: true, words };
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
    const where = autoSettingsPath(project.name);
    if (!threadId || threadId !== task.orchestratorThreadId)
      return { kind: "refused", reason: "only the task's own orchestrator chat ships it automatically", hint: "Call this from the chat that runs the task." };
    for (const extra of task.extraRepos) {
      const listed = project.repos.some((entry) => entry.repo.toLowerCase() === extra.repo.toLowerCase() && entry.baseBranch === extra.baseBranch);
      if (!listed)
        return { kind: "refused", reason: `${extra.repo} (base ${extra.baseBranch}) isn't one of ${project.name}'s repos, and work outside the project's repos ships only on the owner's OK`, hint: "Ask the owner to OK this ship in this chat." };
    }
    if (this.log.pausedAll() !== null)
      return { kind: "refused", reason: "auto-ship is paused for every project (Pause all auto-ships)", hint: `Tell the owner it's paused; they resume it in ${where}, or OK this ship themselves in this chat.` };
    if (policy.pausedAt !== null)
      return { kind: "refused", reason: `auto-ship is paused for ${project.name}`, hint: `Tell the owner it's paused; they resume it in ${where}, or OK this ship themselves in this chat.` };
    if (Date.parse(policy.effectiveAt) > Date.now())
      return { kind: "refused", reason: `auto-ship for ${project.name} starts at ${policy.effectiveAt} (its ${Math.round(holdMs / 1000)}-second hold)`, hint: "Try again after that." };
    return { kind: "auto", project, policy };
  }

  /** The approving independent review a push ship needs: its task, the head it recorded and its passing checks. */
  private reviewedPush(task: Task): { ok: true; review: ReviewedPush } | { ok: false; reason: string; hint: string } {
    const reviewed = reviewedHeads(this.deps.service.store, task.id);
    if (!reviewed.ok) return { ok: false, reason: reviewed.reason, hint: REREVIEW };
    const independent = this.independent(task, reviewed.reviewId);
    if (independent !== null) return { ok: false, reason: independent, hint: REREVIEW };
    const checks = this.recordedChecks(task, reviewed.reviewId);
    const missing = checks === null || Object.values(checks).some((value) => value === null);
    if (missing)
      return { ok: false, reason: `the approving review ${reviewed.reviewId} recorded no typecheck, test and build run (its CHECKS line is missing or incomplete)`, hint: REREVIEW };
    const failing = Object.entries(checks).filter(([name, value]) => (name === "tests" ? value !== "pass" : value !== "pass" && value !== "none"));
    if (failing.length > 0)
      return { ok: false, reason: `the approving review ${reviewed.reviewId}'s checks didn't pass (${failing.map(([name, value]) => `${name}=${value}`).join(", ")})`, hint: "Have the task fix them, then request a new review." };
    return { ok: true, review: { reviewId: reviewed.reviewId, heads: reviewed.heads, checks: Object.entries(checks).map(([name, state]) => ({ name, state: String(state) })) } };
  }

  /** Why this review isn't an independent review task of this task; null if it is. */
  private independent(task: Task, reviewId: string): string | null {
    const review = this.deps.service.store.get(reviewId);
    if (!review || review.role !== "review" || review.parentTaskId !== task.id || review.id === task.id)
      return `the approval ${reviewId} isn't an independent review task of ${task.id}`;
    return null;
  }

  /** The CHECKS a review recorded with its head (BoatService.settleReview). */
  private recordedChecks(task: Task, reviewId: string): Record<"typecheck" | "tests" | "build", string | null> | null {
    const event = this.deps.service.store.latestEvent(task.id, "review-head");
    try {
      const parsed = event ? (JSON.parse(event.text) as { reviewId?: string; checks?: Record<string, string | null> | null }) : null;
      if (!parsed || parsed.reviewId !== reviewId || !parsed.checks) return null;
      return { typecheck: parsed.checks.typecheck ?? null, tests: parsed.checks.tests ?? null, build: parsed.checks.build ?? null };
    } catch {
      return null;
    }
  }

  /**
   * boat_ship's auto path (push): null when the task's project doesn't ship
   * automatically. Checked now, then again right before the push (fetching
   * the base), after a 30-second hold the kill switch can stop.
   */
  shipConsent(task: Task, threadId: string | null | undefined, signal?: AbortSignal): ShipConsent | null {
    const target = this.target(task, threadId);
    if (target.kind === "none" || task.delivery !== "push") return null;
    if (target.kind === "refused") return { ok: false, reason: target.reason, hint: target.hint };
    const first = this.reviewedPush(task);
    if (!first.ok) return { ok: false, reason: first.reason, hint: first.hint };
    const { project, policy } = target;
    const review = first.review;
    let pinned = false;
    const verify = async (current: Task) => {
      const again = this.target(current, threadId);
      if (again.kind !== "auto" || again.policy.id !== policy.id)
        throw new TaskError(`Not shipped: ${again.kind === "refused" ? again.reason : `auto-ship is off for ${project.name} now`}.`, "auto_off", again.kind === "refused" ? again.hint : "Ask the owner to OK this ship in this chat.");
      const now = this.reviewedPush(current);
      if (!now.ok || now.review.reviewId !== review.reviewId)
        throw new TaskError(`Not shipped: ${now.ok ? `a newer review (${now.review.reviewId}) replaced ${review.reviewId}` : now.reason}.`, "approval_stale", REREVIEW);
      const heads = await this.deps.service.readHeads(current, signal, { fetch: true });
      if (!heads) throw new TaskError("Not shipped: Harbormaster couldn't fetch the base and read the task's commits in its sandbox. Try again.", "ship_check_failed");
      const why = headMismatch(review.reviewId, review.heads, heads, current.baseBranch ?? "the base");
      if (why) throw new TaskError(`Not shipped: ${why}.`, "approval_stale", why.includes("moved") ? `Have the task rebase onto the latest ${current.baseBranch}, then request a new review; it ships automatically once that review approves the new head.` : REREVIEW);
    };
    return {
      ok: true,
      approval: `automatically under the owner's auto-ship policy ${policy.id} for ${project.name} (independent review ${review.reviewId}; ${review.checks.map((check) => `${check.name} ${check.state}`).join(", ")})`,
      beforeShip: async (current) => {
        await verify(current);
        await this.hold(project, current, signal, "ship");
        await verify(current);
        pinned = true;
        return { pin: review.heads };
      },
      ran: (_evidence, shipped) => {
        for (const entry of shipped ?? []) {
          const head = review.heads.find((repo) => repo.path === entry.path);
          const repo = entry.path === task.repoPath ? task.repo : (task.extraRepos.find((extra) => extra.path === entry.path)?.repo ?? task.repo);
          this.log.add({
            projectId: project.id, kind: "shipped", by: "plugin", taskId: task.id, title: task.title, repo, baseBranch: entry.baseBranch,
            head: head?.head ?? entry.sha, base: head?.base ?? null, landedSha: entry.sha, reviewTaskId: review.reviewId, checks: review.checks, policyId: policy.id, ref: policy.ref,
          });
        }
        this.deps.changed();
      },
      failed: (reason) => {
        if (!pinned) return;
        this.failure(project, task, reason, { reviewTaskId: review.reviewId, policyId: policy.id, checks: review.checks });
      },
    };
  }

  /** A failure after the checks passed: the audit says so, and the owner gets a notice (the one per-item thing they see). */
  private failure(project: BoatProject, task: Task, reason: string, extra: Partial<AutoShipEntry>): void {
    this.log.add({ projectId: project.id, kind: "failed", by: "plugin", taskId: task.id, title: task.title, repo: task.repo, baseBranch: task.baseBranch, prUrl: task.prUrl, detail: reason.slice(0, 600), ...extra });
    void this.deps
      .notify({ title: `Auto-ship failed: ${task.title}`, body: reason.slice(0, 300), ...(task.orchestratorThreadId ? { threadId: task.orchestratorThreadId } : {}) })
      .catch((error: unknown) => this.deps.warn(`auto-ship notice: ${error instanceof Error ? error.message : String(error)}`));
    this.deps.changed();
  }

  /** The 30-second hold: a ship waits here, and the kill switch (pause, pause all, off) stops it instantly. */
  private async hold(project: BoatProject, task: Task, signal: AbortSignal | undefined, what: "ship" | "merge"): Promise<void> {
    const controller = new AbortController();
    const onAbort = () => controller.abort();
    signal?.addEventListener("abort", onAbort, { once: true });
    this.held.set(task.id, { projectId: project.id, taskId: task.id, title: task.title, until: new Date(Date.now() + holdMs).toISOString(), controller });
    this.deps.changed();
    try {
      await waitOut(holdMs, controller.signal);
    } catch {
      if (signal?.aborted) throw new TaskError(`Not ${what === "ship" ? "shipped" : "merged"}: it stopped during its hold.`, "cancelled");
      this.log.add({ projectId: project.id, kind: "stopped", by: "plugin", taskId: task.id, title: task.title, repo: task.repo, baseBranch: task.baseBranch, detail: "The kill switch stopped it during its hold" });
      throw new TaskError(
        `Not ${what === "ship" ? "shipped" : "merged"}: auto-ship was paused or turned off for ${project.name} during the ${Math.round(holdMs / 1000)}-second hold, and nothing ${what === "ship" ? "was pushed" : "was merged"}.`,
        "auto_paused",
        "Tell the owner; once they resume it, ship again.",
      );
    } finally {
      signal?.removeEventListener("abort", onAbort);
      this.held.delete(task.id);
      this.deps.changed();
    }
  }

  /** The approving independent review of a pull request task, and the pull request head and base it recorded. */
  private reviewedPullRequest(task: Task): { ok: true; review: ReviewedPullRequest } | { ok: false; reason: string; hint: string } {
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
    return { ok: true, review: { reviewId, pr: parsed.pr } };
  }

  /**
   * boat_ship on a pull request task of an auto project: merge it at exactly
   * the head its independent review approved, once GitHub's checks on that
   * head passed and its branch rules allow it.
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
    const verify = async (current: Task): Promise<PullRequestFacts> => {
      const again = this.target(current, threadId);
      if (again.kind !== "auto" || again.policy.id !== policy.id)
        throw new TaskError(`Not merged: ${again.kind === "refused" ? again.reason : `auto-ship is off for ${project.name} now`}.`, "auto_off", again.kind === "refused" ? again.hint : "Ask the owner to merge it.");
      const now = this.reviewedPullRequest(current);
      if (!now.ok || now.review.reviewId !== review.reviewId) throw new TaskError(`Not merged: ${now.ok ? `a newer review (${now.review.reviewId}) replaced ${review.reviewId}` : now.reason}.`, "approval_stale", REREVIEW);
      let facts = await this.deps.github.pullRequest(current.repo!, current.prUrl!, signal);
      let why = pullRequestMismatch(review, facts, base);
      // A task's draft pull request, once everything else checks out: take it out of draft and read it again.
      if (why === null && facts.draft) {
        await this.deps.github.markReady(facts, signal);
        facts = await this.deps.github.pullRequest(current.repo!, current.prUrl!, signal);
        why = pullRequestMismatch(review, facts, base);
        if (why === null && facts.draft) why = "GitHub still shows it as a draft";
      }
      if (why) throw new TaskError(`Not merged: ${why}.`, why.includes("check") ? "checks_not_passing" : "approval_stale", hintFor(why, base));
      return facts;
    };
    await verify(task);
    await this.hold(project, task, signal, "merge");
    const facts = await verify(this.deps.service.store.get(task.id) ?? task);
    let started = false;
    let outcome: "merged" | "queued";
    try {
      outcome = await this.deps.merge(task.id, facts, signal, async (current) => {
        const again = await verify(current);
        if (again.head !== facts.head) throw new TaskError("Not merged: the pull request's head changed.", "approval_stale", REREVIEW);
        started = true;
      }, `merged automatically after independent review ${review.reviewId};`);
    } catch (error) {
      if (started) this.failure(project, task, error instanceof Error ? error.message : String(error), { reviewTaskId: review.reviewId, policyId: policy.id, head: facts.head, base: facts.base });
      throw error;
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
  if (owners.length === 0 || owners.some((project) => project.delivery !== "auto" || !project.autoShip)) return null;
  return owners.find((entry) => entry.id === task.boatProject) ?? null;
}

function undoBody(entry: AutoShipEntry): string {
  return `Undoes ${entry.kind === "merged" ? `the automatic merge of ${entry.prUrl}` : `the automatic ship of ${entry.head ? shortSha(entry.head) : "a task"} to ${entry.baseBranch}`} (Harbormaster task ${entry.taskId ?? "?"}, reviewed by ${entry.reviewTaskId ?? "?"}), at the owner's request.`;
}

/** Why the heads read now aren't the reviewed ones (head, branch, then base); null if they are. */
export function headMismatch(reviewId: string, reviewed: readonly RepoHead[], now: readonly RepoHead[], baseBranch: string): string | null {
  if (!sameHeads(reviewed, now)) return `the task's commits aren't the ones review ${reviewId} approved (${headChange(reviewed, now)})`;
  const moved = reviewed.find((repo) => now.find((other) => other.path === repo.path)?.base !== repo.base);
  if (moved) {
    const current = now.find((other) => other.path === moved.path)!;
    return `${baseBranch} moved since review ${reviewId} (reviewed on ${shortSha(moved.base)}, now ${shortSha(current.base)})`;
  }
  return null;
}

const GREEN = ["SUCCESS", "NEUTRAL", "SKIPPED"];

/** Why this pull request can't merge automatically now; null if it can (a draft is handled by the caller). */
export function pullRequestMismatch(review: ReviewedPullRequest, facts: PullRequestFacts, base: string | null): string | null {
  if (facts.state !== "OPEN") return `the pull request is ${facts.state.toLowerCase()}`;
  if (base !== null && facts.baseBranch !== base) return `it targets ${facts.baseBranch}, not ${base}: auto merges only into the project's base branch`;
  if (facts.head !== review.pr.head) return `its head isn't the one review ${review.reviewId} approved (approved ${shortSha(review.pr.head)}, now ${shortSha(facts.head)})`;
  if (facts.base !== review.pr.base) return `${facts.baseBranch} moved since review ${review.reviewId} (reviewed on ${shortSha(review.pr.base)}, now ${shortSha(facts.base)})`;
  if (facts.checksTruncated) return "it has more checks than Harbormaster can read, so it can't verify them all";
  if (facts.checks.length === 0) return `GitHub has no checks for ${shortSha(facts.head)}; auto merges only after its checks pass`;
  const red = facts.checks.filter((check) => !GREEN.includes(check.state));
  if (red.length > 0) return `its checks on ${shortSha(facts.head)} didn't all pass (${red.slice(0, 5).map((check) => `${check.name}: ${check.state.toLowerCase()}`).join(", ")}${red.length > 5 ? ` and ${red.length - 5} more` : ""})`;
  if (facts.draft) return null;
  if (facts.mergeable !== "MERGEABLE") return `GitHub says it can't merge cleanly (${facts.mergeable.toLowerCase()})`;
  if (["CHANGES_REQUESTED", "REVIEW_REQUIRED"].includes(facts.reviewDecision)) return `GitHub's required reviews aren't met (${facts.reviewDecision.toLowerCase().replace("_", " ")})`;
  if (facts.mergeState !== "CLEAN") return `GitHub's branch rules don't allow the merge yet (${facts.mergeState.toLowerCase()})`;
  if (facts.mergeMethod === null) return "the repository has no merge method enabled";
  return null;
}

function hintFor(why: string, base: string | null): string {
  if (why.includes("moved")) return `Have the task update its branch onto the latest ${base ?? "base"}, then request a new review; it merges automatically once that review approves the new head.`;
  if (why.includes("head isn't")) return REREVIEW;
  if (why.includes("check")) return "Wait for the checks to finish, or have the task fix them and request a new review.";
  return "Tell the owner what GitHub says; auto never overrides branch rules or required reviews.";
}
