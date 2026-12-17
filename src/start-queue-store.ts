import { createHash, randomUUID } from "node:crypto";
import type Database from "better-sqlite3";
import { z } from "zod";
import { startQuotaSchema, type QueuedStartDto } from "../contract-start-queue.ts";
import { MACHINE_TYPES } from "./providers/types.ts";
import { newTaskId, type Provider, type Task } from "./store.ts";
import { TaskError, type StartTaskInput } from "./service.ts";
import { TIERS } from "./tiers.ts";
import { workMatch, type ParentWork, type StartedWork } from "./start-queue-match.ts";

const text = (max = 200) => z.string().max(max).nullable().optional();
const projectSchema = z.object({
  id: z.string().min(1).max(200), name: z.string().min(1).max(200), repos: z.array(z.object({ repo: z.string().max(200), baseBranch: z.string().max(200) })).min(1).max(8),
  environment: text(), snapshot: text(), protocolPath: text(300), workerMode: z.enum(["boat", "chat"]), delivery: z.enum(["pr", "push"]),
  protectedBranches: z.array(z.string().max(200)).max(50), instructions: z.string().max(10_000), source: z.enum(["boat", "local"]), bbProjectId: text(), reviewer: z.enum(["claude", "codex", "none"]).nullable().optional(),
  sandboxProvider: z.string().regex(/^[a-z0-9-]{1,40}$/).optional(), sandboxSystem: z.enum(["linux", "macos"]).optional(),
});
/** No closures/signals/internal launch capabilities may cross the durable boundary. */
export const queuedInputSchema = z.object({
  purpose: z.enum(["design"]).nullable().optional(),
  title: z.string().trim().min(1).max(200), compactTitle: text(120), role: z.enum(["implement", "review", "custom"]), brief: z.string().trim().min(1).max(100_000),
  repo: text(), branch: text(), baseBranch: text(), pr: text(1000), provider: z.enum(["claude", "codex"]).nullable().optional(), model: text(), reasoningEffort: text(40),
  tier: z.enum(TIERS).nullable().optional(), reason: text(4000), userApproved: z.boolean().optional(), flexibleAgent: z.boolean().optional(),
  sandboxSystem: z.enum(["linux", "macos"]).optional(),
  sandbox: text(), machineType: z.enum(MACHINE_TYPES).nullable().optional(), parentTaskId: text(), orchestratorThreadId: text(), projectId: text(),
  project: projectSchema.nullable().optional(), environment: text(), snapshot: text(), runner: z.enum(["boat", "chat"]).nullable().optional(),
  confirmUntrustedChat: z.array(z.string().max(200)).max(20).nullable().optional(), evidence: z.boolean().optional(), measureMemory: z.boolean().optional(),
}).strict();
export type QueuedInput = z.infer<typeof queuedInputSchema>;
export function durableStartInput(input: StartTaskInput): QueuedInput {
  const { signal: _signal, nativeReview: _review, queuedStart: _queued, subscriptionGuard: _guard, sameWork: _same, requestedAt: _asked, ...plain } = input;
  if (_review || _queued || _guard || _same) throw new Error("Internal launch capabilities cannot be enqueued again.");
  return queuedInputSchema.parse(plain);
}
export function queueDigest(value: unknown): string {
  const sorted = (v: unknown): unknown => Array.isArray(v) ? v.map(sorted) : v && typeof v === "object" ? Object.fromEntries(Object.entries(v).filter(([, x]) => x !== undefined).sort(([a],[b]) => a.localeCompare(b)).map(([k,x]) => [k,sorted(x)])) : v;
  return createHash("sha256").update(JSON.stringify(sorted(value))).digest("hex");
}
export const claudeStartConsentSchema = z.object({
  provider: z.literal("claude"), digest: z.string(), reservedTaskId: z.string(), policyDigest: z.string(),
  quotas: z.array(startQuotaSchema).max(2), quotedAt: z.string(), expiresAt: z.string(), confirmedAt: z.string(),
}).strict();
export type ClaudeStartConsent = z.infer<typeof claudeStartConsentSchema>;
export interface QueuedStart { claudeConsent: ClaudeStartConsent | null; dto: QueuedStartDto; input: QueuedInput; digest: string; parentGeneration: string | null; reservedTaskId: string; linkedTaskId: string | null; keptTaskIds: string[] }
/** What a start did to waiting requests for its work (src/start-queue-match.ts). */
export interface SameWork { started: string[]; held: string[] }
/** What a start raced: the requests waiting when it began, and when it was asked for. */
export interface StartRace { watched: readonly string[]; since?: string }
const agentName = (provider: Provider) => provider === "codex" ? "Codex" : "Claude";
const startedAs = (task: StartedWork) => `Started as ${task.id} on ${agentName(task.provider)}.`;
const maybeStartedAs = (task: StartedWork) => `Maybe the same work as ${task.id} on ${agentName(task.provider)}. It won't start until you choose.`;
function keptIds(value: unknown): string[] {
  if (value == null) return [];
  const parsed = z.array(z.string().max(100)).max(20).safeParse(JSON.parse(String(value)));
  return parsed.success ? parsed.data : [];
}
export class StartQueueStore {
  private readonly db: () => Database.Database;
  constructor(db: () => Database.Database) { this.db = db; }
  private decode(row: Record<string, unknown>): QueuedStart {
    const input = queuedInputSchema.parse(JSON.parse(String(row.input)));
    if (queueDigest({ input, parentGeneration: row.parent_generation }) !== row.digest) throw new Error("Queued request data changed. Cancel it and request the work again.");
    const claudeConsent = row.claude_paid_consent == null ? null : claudeStartConsentSchema.parse(JSON.parse(String(row.claude_paid_consent)));
    if (claudeConsent && (claudeConsent.digest !== row.digest || claudeConsent.reservedTaskId !== row.reserved_task_id || input.role === "review" || input.parentTaskId)) throw new Error("Queued Claude consent does not match its original request.");
    const taskId = row.task_id as string | null, linkedTaskId = (row.linked_task_id ?? null) as string | null;
    return { claudeConsent, input, digest: String(row.digest), parentGeneration: row.parent_generation as string | null, reservedTaskId: String(row.reserved_task_id), linkedTaskId, keptTaskIds: keptIds(row.kept_task_ids), dto: {
      claudePaidContinuation: claudeConsent !== null, id: String(row.id), revision: Number(row.revision), state: row.state as QueuedStartDto["state"], title: input.title,
      threadId: input.orchestratorThreadId ?? null, parentTaskId: input.parentTaskId ?? null, taskId,
      createdAt: String(row.created_at), updatedAt: String(row.updated_at), message: String(row.message), resetsAt: row.resets_at as string | null, requestedProvider: input.provider ?? null,
      startedElsewhere: taskId !== null && taskId !== String(row.reserved_task_id), linkedTaskId,
    } };
  }
  get(id: string): QueuedStart | null { const row = this.db().prepare("SELECT * FROM start_queue WHERE id=?").get(id) as Record<string, unknown> | undefined; return row ? this.decode(row) : null; }
  list(includeFinished = false): QueuedStart[] { return (this.db().prepare(`SELECT * FROM start_queue ${includeFinished ? "ORDER BY updated_at DESC,id" : "WHERE state IN ('waiting','dispatching') ORDER BY created_at,id"} LIMIT 200`).all() as Record<string, unknown>[]).map(row => this.decode(row)); }
  pending(input: QueuedInput, parentGeneration: string | null): QueuedStart | null {
    const row = this.db().prepare("SELECT * FROM start_queue WHERE digest=? AND state IN ('waiting','dispatching')").get(queueDigest({ input, parentGeneration })) as Record<string, unknown> | undefined;
    return row ? this.decode(row) : null;
  }
  enqueue(input: QueuedInput, parentGeneration: string | null, message: string, resetsAt: string | null): QueuedStart {
    const digest = queueDigest({ input, parentGeneration });
    const existing = this.pending(input, parentGeneration);
    if (existing) return existing;
    if (this.list().length >= 100) throw new Error("The waiting-work queue is full. Cancel an existing request first.");
    const id = `qs_${randomUUID()}`, now = new Date().toISOString();
    this.db().prepare("INSERT INTO start_queue(id,state,input,digest,parent_generation,reserved_task_id,created_at,updated_at,message,resets_at) VALUES (?,'waiting',?,?,?,?,?,?,?,?)").run(id, JSON.stringify(input), digest, parentGeneration, newTaskId(), now, now, message.slice(0,1000), resetsAt);
    // Finished receipts are bounded; live entries are never removed.
    this.db().prepare("DELETE FROM start_queue WHERE id IN (SELECT id FROM start_queue WHERE state IN ('started','failed','cancelled') ORDER BY updated_at DESC LIMIT -1 OFFSET 1000)").run();
    return this.get(id)!;
  }
  transition(id: string, revision: number, from: QueuedStartDto["state"][], to: QueuedStartDto["state"], message: string, resetsAt: string | null = null): QueuedStart | null {
    const result = this.db().prepare(`UPDATE start_queue SET state=?,revision=revision+1,updated_at=?,message=?,resets_at=? WHERE id=? AND revision=? AND state IN (${from.map(()=>"?").join(",")})`).run(to, new Date().toISOString(), message.slice(0,1000), resetsAt, id, revision, ...from);
    return result.changes ? this.get(id) : null;
  }
  /** Only the native paid-start interaction calls this after an explicit scoped submission. */
  approveClaude(entry: QueuedStart, consent: ClaudeStartConsent): QueuedStart | null {
    const parsed = claudeStartConsentSchema.parse(consent);
    if (parsed.digest !== entry.digest || parsed.reservedTaskId !== entry.reservedTaskId || entry.input.role === "review" || entry.input.parentTaskId) throw new Error("Claude consent must belong to one original non-review request.");
    const result = this.db().prepare("UPDATE start_queue SET claude_paid_consent=?,revision=revision+1,updated_at=?,message=? WHERE id=? AND revision=? AND digest=? AND reserved_task_id=? AND state='waiting'").run(JSON.stringify(parsed), new Date().toISOString(), "Claude continuation approved for this request only. Checking before starting.", entry.dto.id, entry.dto.revision, entry.digest, entry.reservedTaskId);
    return result.changes ? this.get(entry.dto.id) : null;
  }
  /**
   * The queue receipt and actual registry insertion share one synchronous DB
   * transaction. It is also the drain's last check, with nothing awaited
   * after it: a request consumed, held or cancelled meanwhile, or whose work
   * a task already does, starts nothing.
   */
  attach(entry: QueuedStart, task: Task, insert: () => Task): Task {
    const db = this.db(); db.exec("BEGIN IMMEDIATE");
    let open = true;
    try {
      const current = this.get(entry.dto.id);
      if (!current || current.dto.state !== "dispatching" || current.dto.revision !== entry.dto.revision || current.digest !== entry.digest || task.id !== current.reservedTaskId || current.dto.taskId !== null || current.linkedTaskId !== null) throw new Error("Queued start changed before task creation.");
      if (db.prepare("SELECT 1 FROM tasks WHERE id=?").get(task.id)) throw new Error("This queued request's task already exists.");
      // A start outside the queue (a review, an older path) may already do this work.
      const existing = this.startedSince(current);
      if (existing) {
        const same = existing.match === "same";
        if (same) this.consume(current, existing.task); else this.hold(current, existing.task);
        db.exec("COMMIT"); open = false;
        throw new TaskError(same ? `This request already started as ${existing.task.id}. No second task was started.` : maybeStartedAs(existing.task), same ? "queued_start_started" : "queued_start_held");
      }
      const saved = insert();
      db.prepare("UPDATE start_queue SET state='started',task_id=?,revision=revision+1,updated_at=?,message=? WHERE id=?").run(task.id, new Date().toISOString(), `Started task ${task.id}.`, entry.dto.id);
      // Another waiting request for the same work never starts a second task.
      this.settle(saved, { except: entry.dto.id });
      db.exec("COMMIT"); open = false; return saved;
    } catch (error) { if (open) db.exec("ROLLBACK"); throw error; }
  }
  /**
   * A start that isn't a waiting request's own (the owner's switch, a lead
   * dispatching the same work again, a review, a manual start): one
   * transaction with its registry insertion. A named or same-work request
   * that started while this start prepared refuses this second task.
   */
  startElsewhere(task: Task, insert: () => Task, scope: { named: string | null; anyChat: boolean } & StartRace): { task: Task; sameWork: SameWork } {
    const db = this.db(); db.exec("BEGIN IMMEDIATE");
    try {
      for (const entry of this.startedWhile(scope, task.orchestratorThreadId ?? null, scope.anyChat, task.id)) {
        if (entry.dto.id === scope.named || workMatch(entry.input, this.parentWork(entry.input.parentTaskId), task) === "same") throw new TaskError(`Waiting request ${entry.dto.id} already started as ${entry.dto.taskId}. No second task was started.`, "queued_start_started");
      }
      const saved = insert();
      const sameWork = this.settle(saved, { named: scope.named, anyChat: scope.anyChat, briefAlone: true });
      db.exec("COMMIT"); return { task: saved, sameWork };
    } catch (error) { db.exec("ROLLBACK"); throw error; }
  }
  /**
   * The requests that started as another task while a start prepared: those
   * waiting when it began, and any in its scope started since then.
   */
  startedWhile(race: StartRace, threadId: string | null, anyChat: boolean, except: string | null = null): QueuedStart[] {
    const ids = new Set(race.watched);
    if (race.since) for (const row of this.db().prepare("SELECT id FROM start_queue WHERE state='started' AND updated_at>=? ORDER BY updated_at DESC LIMIT 200").all(race.since) as { id: string }[]) ids.add(row.id);
    return [...ids].flatMap(id => {
      const entry = this.read(id);
      return entry?.dto.state === "started" && entry.dto.taskId && entry.dto.taskId !== except && (anyChat || entry.dto.threadId === threadId) ? [entry] : [];
    });
  }
  /** Live requests a start may concern: its chat's, or every chat's for the owner's own start. */
  live(threadId: string | null, anyChat = false): QueuedStart[] {
    const rows = this.db().prepare("SELECT * FROM start_queue WHERE state IN ('waiting','dispatching') ORDER BY created_at,id LIMIT 200").all() as Record<string, unknown>[];
    return rows.flatMap(row => { try { const entry = this.decode(row); return anyChat || entry.dto.threadId === threadId ? [entry] : []; } catch { return []; } });
  }
  /** The owner says the tied start is other work: it starts on its own again, never tied to that task twice. */
  keep(id: string, revision: number): QueuedStart | null {
    const entry = this.get(id);
    if (!entry?.linkedTaskId || entry.dto.revision !== revision || entry.dto.state !== "waiting") return null;
    const kept = [...new Set([...entry.keptTaskIds, entry.linkedTaskId])].slice(-20);
    const result = this.db().prepare("UPDATE start_queue SET linked_task_id=NULL,kept_task_ids=?,revision=revision+1,updated_at=?,message=? WHERE id=? AND revision=? AND state='waiting' AND linked_task_id=?")
      .run(JSON.stringify(kept), new Date().toISOString(), `Kept queued as other work than ${entry.linkedTaskId}. It starts when an agent has room.`, id, revision, entry.linkedTaskId);
    return result.changes ? this.get(id) : null;
  }
  /** A start that had to wait may be a task's work that started meanwhile: it waits for the owner's choice. */
  holdFor(entry: QueuedStart, task: StartedWork): QueuedStart | null { return this.hold(entry, task) ? this.get(entry.dto.id) : null; }
  /** A start that names a waiting request was queued itself: the named one is replaced, never run too. */
  replace(id: string, by: string): QueuedStart | null {
    const result = this.db().prepare("UPDATE start_queue SET state='cancelled',linked_task_id=NULL,revision=revision+1,updated_at=?,message=? WHERE id=? AND id<>? AND state IN ('waiting','dispatching')").run(new Date().toISOString(), `Replaced by request ${by}. This one won't start.`, id, by);
    return result.changes ? this.get(id) : null;
  }
  private read(id: string): QueuedStart | null { try { return this.get(id); } catch { return null; } }
  private parentWork(id: string | null | undefined): ParentWork {
    if (!id) return null;
    const row = this.db().prepare("SELECT repo,base_branch,sandbox_system FROM tasks WHERE id=?").get(id) as Record<string, unknown> | undefined;
    return row ? { repo: (row.repo ?? null) as string | null, baseBranch: (row.base_branch ?? null) as string | null, ...(row.sandbox_system === "macos" ? { sandboxSystem: "macos" as const } : {}) } : null;
  }
  /**
   * The latest task in the request's chat, recorded since it was queued, that
   * does (else may do) its work. A task's created_at is set before its start's
   * own checks, so its "created" event, written with its insertion, counts too.
   */
  private startedSince(entry: QueuedStart): { task: StartedWork; match: "same" | "similar" } | null {
    const rows = this.db().prepare("SELECT id,title,role,brief,repo,branch,base_branch,parent_task_id,orchestrator_thread_id,pr_url,provider,sandbox_system FROM tasks t WHERE orchestrator_thread_id IS ? AND id<>? AND (created_at>=? OR EXISTS (SELECT 1 FROM task_events e WHERE e.task_id=t.id AND e.kind='created' AND e.at>=?)) ORDER BY created_at DESC,id DESC LIMIT 500")
      .all(entry.dto.threadId, entry.reservedTaskId, entry.dto.createdAt, entry.dto.createdAt) as Record<string, unknown>[];
    const parent = this.parentWork(entry.input.parentTaskId);
    let similar: StartedWork | null = null;
    for (const row of rows) {
      const task: StartedWork = { id: String(row.id), title: String(row.title), role: row.role as Task["role"], brief: String(row.brief ?? ""), repo: (row.repo ?? null) as string | null, branch: (row.branch ?? null) as string | null, baseBranch: (row.base_branch ?? null) as string | null,
        parentTaskId: (row.parent_task_id ?? null) as string | null, orchestratorThreadId: (row.orchestrator_thread_id ?? null) as string | null, prUrl: (row.pr_url ?? null) as string | null, provider: row.provider as Provider, ...(row.sandbox_system === "macos" ? { sandboxSystem: "macos" as const } : {}) };
      if (entry.keptTaskIds.includes(task.id)) continue;
      const match = workMatch(entry.input, parent, task);
      if (match === "same") return { task, match };
      if (match === "similar") similar ??= task;
    }
    return similar ? { task: similar, match: "similar" } : null;
  }
  /** Inside a start's insertion transaction: same work is marked started with it; maybe-same work holds for the owner. */
  private settle(task: StartedWork, options: { except?: string; named?: string | null; anyChat?: boolean; briefAlone?: boolean }): SameWork {
    const result: SameWork = { started: [], held: [] };
    for (const entry of this.live(task.orchestratorThreadId ?? null, options.anyChat === true)) {
      if (entry.dto.id === options.except || entry.keptTaskIds.includes(task.id)) continue;
      const match = entry.dto.id === options.named ? "same" : workMatch(entry.input, this.parentWork(entry.input.parentTaskId), task, options.briefAlone === true);
      if (match === "same" && this.consume(entry, task)) result.started.push(entry.dto.id);
      else if (match === "similar" && !entry.linkedTaskId && this.hold(entry, task)) result.held.push(entry.dto.id);
    }
    return result;
  }
  private consume(entry: QueuedStart, task: StartedWork): boolean {
    return this.db().prepare("UPDATE start_queue SET state='started',task_id=?,linked_task_id=NULL,revision=revision+1,updated_at=?,message=? WHERE id=? AND state IN ('waiting','dispatching')").run(task.id, new Date().toISOString(), startedAs(task), entry.dto.id).changes > 0;
  }
  private hold(entry: QueuedStart, task: StartedWork): boolean {
    return this.db().prepare("UPDATE start_queue SET state='waiting',linked_task_id=?,revision=revision+1,updated_at=?,message=? WHERE id=? AND state IN ('waiting','dispatching') AND linked_task_id IS NULL").run(task.id, new Date().toISOString(), maybeStartedAs(task), entry.dto.id).changes > 0;
  }
}
