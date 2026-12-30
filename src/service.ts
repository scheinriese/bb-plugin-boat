import { isHarnessLimitNotice } from "./limit-notice.ts";
import { UNKNOWN_WINDOW, classifyProviderError, limitAdvice, limitHitText, mergeWindows, readingText, readingWindow, type LimitWindow } from "./limit-window.ts";
import { machineName as instaboxMachineName, instaboxLeaseInput } from "./providers/instabox/provider.ts";
import { approvalOnHold, headsScript, parseHeads, REVIEW_HOLD, sameHeads, shortSha, type HeadRead } from "./review-heads.ts";
import { archiveFailed, archiveStillCurrent, archiveTask, type ArchivedRepo, type ArchiveFailure, type ArchiveOutcome, type ArchiveTarget } from "./archive-work.ts";

import type { RepoHead } from "../contract-team.ts";
import { ownMacEvent, ownMacTaskNotice } from "./ownmac-notices.ts";
import { legacyMacAdoptionSchema, macRentalQuoteSchema, type LegacyMacAdoptionEvidence, type MacRentalQuote, type OwnMacNotice } from "../contract-ownmac.ts";
import { CLEANUP_NOTICE_PREFIX, tokenExposureNotice } from "../credential-warnings.ts";
import { createCodexHealthCheck } from "./codex-health.ts";
import { providerFailureCard } from "../provider-failure.ts";
import { canHostMac, macTaskResources } from "./providers/types.ts";
import type { MacLease, MacWorkOutcome } from "./mac-leases.ts";
import { reviewerSchema, type Reviewer } from "../contract-review.ts";
import { resolveReviewer, reviewGeneration, nativeReviewSourceSchema, type NativeReviewSource } from "./review-policy.ts";
import { getPullRequest, pullRequestNumber } from "./github.ts";
import { parseChecks } from "./briefs.ts";
// The plugin's core: sandboxes, tasks, dispatch, and the completion sweep.
// CLI commands, agent tools, RPC (UI) and the background monitor are thin
// layers over this class.
import { BUILTIN_CONFIG_NAMES, evidenceInstallScript, evidenceLinks, installSummary, parseEvidenceSource, parseInstallResult, type EvidenceSource } from "./evidence.ts";
import { randomUUID } from "node:crypto";
import { assertBranch, busyProcesses, finalResponse, normalizeRepo, programName, promptStatus } from "./providers/boat/api.ts";
import {
  ACTIVE_STATES,
  DEFAULT_PROVIDER_ID,
  ProviderError,
  autoStopHours,
  isNotFound,
  type CapacityReport as Limits,
  type CheckoutMode,
  type MachineType,
  type PrepareOptions,
  type PreparedRepo,
  type SandboxInfo as Sandbox,
  type SandboxProvider,
  type SavedSnapshot,
  type ShipConflict,
  type ShipResult,
  type ShipPin,
  type EnvironmentInfo,
} from "./providers/types.ts";
import { providerRegistry, type ProviderRegistry, type ProviderSource } from "./providers/registry.ts";
import { shellQuote } from "./providers/shell.ts";
import { SANDBOX_REPOS, type RepoSteps } from "./sandbox-repos.ts";
import { checksScript, checksTimeoutMs, DEFAULT_DEPENDENCY_INSTALL, installText, parseChecks as parseCheckRun, type CheckTarget, type ChecksOutcome, type DependencyInstall, type ProjectCheck } from "./auto-checks.ts";
import { checkPreview, previewLink, previewView, type PreviewView } from "./previews.ts";
import { KEEP_LIMIT_MS, describeWork, hasWork } from "./activity.ts";
import { aiProxyPrice, type AiProxyState } from "./providers/boat/api.ts";
import { bootstrapFailureMessage, retryableBootstrap } from "./bootstrap.ts";
import { alwaysProtectedBranches, protectedBranches, normalizeProject, toOrchestratorProject, type OrchestratorProject, type ProjectRepo } from "./projects.ts";
import {
  composeEvidencePrompt,
  composeFollowupPrompt,
  composeHandoverPrompt,
  deepMode,
  composeInitialPrompt,
  extractPrUrl,
  parsePreview,
  parseReport,
} from "./briefs.ts";
import {
  OPEN_STATUSES,
  TaskStore,
  newTaskId,
  type Preview,
  type PreviewHealth,
  type Provider,
  type Runner,
  type SinceApproval,
  type Task,
  type TaskRole,
  type TaskStatus,
} from "./store.ts";
import { changedSinceApproval, parseSinceApproval, sinceApprovalScript } from "./ship-approval.ts";
import {
  bbModelId,
  boatEffort,
  boatModelId,
  chatChoiceFromBoat,
  choiceFor,
  defaultTierFor,
  effortAgent,
  isTier,
  modelAgent,
  needsFrontierApproval,
  tierSummary,
  type Tier,
  type TierMap,
} from "./tiers.ts";
import { CHAT_PROVIDER, PERSONAL_PROJECT, type ChatRunner, type ChatSpawn, type ChatState, type ChatWhere, type ComposerRequest } from "./chat.ts";
import { NO_PROJECT_SOURCE, type OwnProjectSource } from "./project-sources.ts";
import type { WorkspaceInfo } from "./briefs.ts";
import { quotaStatus, type AgentQuota, type QuotaReader } from "./quota.ts";
import { AGENT_NAME, agentForWork, checksSubscription, effectiveRelay, onlyAgent, otherAgent, startAgent, subscriptionRoom, type AgentChoice, type RelaySettings } from "./relay.ts";
import type { ConnectCheck } from "./connect.ts";
import { renderBoatTranscript, transcriptDir, transcriptPath } from "./transcript.ts";
import type { PreflightInput } from "./providers/boat/setup.ts";
import { governingProject, type PlanSize, type SizedProject } from "./memory.ts";
import { wakeIds, type WakePacer, type WakePermit } from "./wake-pacer.ts";
import { startCheck } from "./sandbox-wake.ts";
import { SandboxSizes } from "./sandbox-size.ts";
import { markResize } from "./disk-trim.ts";
import { completedReview, isReady, resolveTaskStatus, reviewState, type StatusContext, type TaskPublicStatus } from "./board.ts";
import { taskMarker } from "./format.ts";
import {
  AUTO_RETRY_EVENT,
  AUTO_RETRY_RECORD,
  AUTO_RETRY_SKIPPED_EVENT,
  AUTO_RETRY_SKIPPED_TEXT,
  AUTO_RETRY_TEXT,
  INTERRUPT_REQUESTED_EVENT,
  parseAutoRetryRecord,
  readFailedTurn,
  readFailedTurnSettled,
  retriesAfterSteer,
  steerRetryPrompt,
  type FailedTurn,
} from "./steer-retry.ts";

/** The sandbox a task was archived in: Clear all lets go only while it's still that one. */
export interface ArchiveSandbox {
  id: string;
  createdAt: string | null;
}
/** Clear all's archive of one task: where it was archived, or why not. */
export type ArchivedWork = (ArchiveOutcome & { ok: false }) | { ok: true; repos: ArchivedRepo[]; sandbox: ArchiveSandbox };

export interface BoatSettings {
  /** An explicit design purpose prefers Claude; this grants no paid usage permission. */
  preferClaudeForDesign?: boolean;
  boatPath: string;
  environment: string;
  machineType: MachineType;
  /** Size of boat sandboxes that run bb chats (cloud orchestrators). */
  orchestratorMachineType: MachineType;
  implementProvider: Provider;
  implementModel: string;
  reviewProvider: Provider;
  reviewModel: string;
  reasoningEffort: string;
  sandboxTtlHours: number;
  maxActiveSandboxes: number;
  stopIdleAfterMinutes: number;
  macHandBackMarginMinutes?: number;
  macIdleNoticeMinutes?: number;
  freeSlotsWhenFull: boolean;
  deleteSandboxOnClose: boolean;
  reviewSandbox: "auto" | "new" | "same";
  workerInstructions: string;
  /** Continue a turn with the other agent when one hits a usage limit. */
  autoFailover: boolean;
  /** Model and effort per tier and agent (Settings → Orchestrator protocol). */
  modelTiers: TierMap;
  /** From How tasks run (workers): chat when tasks may run as bb chats (each project decides); boat: always headless in boat. */
  workerMode: Runner;
  /** From How tasks run: tasks on repos outside your projects (unknown trust); chat only with "As chats everywhere". */
  adhocWorkerMode: Runner;
  /** Where new orchestrators go in the sidebar: their project's section, Pinned, or nowhere special. */
  sidebarLayout: "sections" | "pinned" | "plain";
  /** Handing orchestrators (and new workers) between Claude and Codex by usage. */
  relay: RelaySettings;
  /** With both agents near their limits, wait instead of using paid extra usage. */
  avoidExtraUsage: boolean;
  /** Where the evidence uploader comes from ("builtin" or "owner/repo:path[@ref]"); empty: off. */
  evidenceUploader: string;
  /** Which agents the plugin uses (both, or only claude or codex): the Coding agents setting, or what boat.dev reports for Auto-detect. With one, everything runs on it. */
  agents: AgentChoice;
  /** The Coding agents setting itself (auto: follow boat.dev). */
  agentsSetting: "auto" | AgentChoice;
  /**
   * Agents boat.dev last reported as not connected while it can't be read now
   * (Auto-detect only). Nothing switches to one on its own.
   */
  notConnectedAgents: Provider[];
  /** Orchestrators that run in a boat sandbox start in Full Access, like task chats. */
  cloudOrchestratorFullAccess: boolean;
  /** Branches protected in every sandbox on top of main and master (the "Extra protected branches" setting). */
  extraProtectedBranches: string[];
  /** Orchestrators ask the user before running more tasks than this at once (0: never ask). */
  tasksBeforeAsking: number;
}

/** A notice that can't go out yet (its orchestrator is being handed over): tried again later. */
export class DeliveryDeferred extends Error {
  constructor(threadId: string) {
    super(`notices for ${threadId} wait for its successor`);
  }
}

export interface ProjectAccess {
  /** The boat environment its workers use (null: boat's default). */
  environment: string | null;
  /** Reading the environment failed. */
  error: string | null;
  /** Names of the environment's variables; values are never read into the plugin's results. */
  secretNames: string[];
  secretFiles: string[];
  passGithub: boolean | null;
  passSecrets: boolean | null;
  passAgentsCredentials: boolean | null;
  /** boat credentials (the boat CLI's login, for the whole account): workers could start, stop and delete any sandbox. */
  passSandboxCredentials: boolean | null;
  proxyAiCredentials: boolean | null;
  /** Sandboxes get placeholder AI keys (the account's `boat ai proxy`, or the environment's proxy toggle); null: couldn't tell. */
  aiProxy: boolean | null;
  /** What the proxy costs, a paid boat add-on ("about $1 a day plus $1 per 1,000 requests"); null: boat didn't say. */
  aiProxyPrice: string | null;
  repos: {
    repo: string;
    baseBranch: string;
    /** boat's GitHub permission as the environment lists it (write, read), or null when it isn't listed. */
    environmentPermission: string | null;
    /** The last check inside a sandbox: write, read, none or expired. */
    lastCheck: { access: string; detail: string | null; checkedAt: string } | null;
  }[];
}

export interface Notification {
  threadId: string;
  tasks: Task[];
}

export interface ServiceHooks {
  settings(): Promise<BoatSettings>;
  /** Aborted when the plugin unloads; background work stops with it. */
  lifecycle: AbortSignal;
  /** Called after every task change so UIs refresh. */
  changed(taskIds: string[]): void;
  /** Deliver finished-turn notices to the threads that dispatched the tasks. */
  notify(notification: Notification): Promise<void>;
  /** debug: the trim before a stop (src/disk-trim.ts); absent, it isn't logged. */
  log: { info(message: string): void; warn(message: string): void; debug?(message: string): void };
  /** Runs workers as bb chats; without it every task is a boat conversation. */
  chat?: ChatRunner;
  /** How the project that has this repo runs its workers (null: not in any project). */
  repoWorkerMode?(repo: string): Runner | null;
  /** Selected project's review default; null inherits global, none disables automatic only. */
  projectReviewer?(projectId: string | null, repo: string | null): Reviewer | null;
  /**
   * How work on this repo and base lands, from the current project settings:
   * push if any project ships it after approval (null: no project has it).
   */
  repoDelivery?(repo: string, baseBranch: string): "pr" | "push" | null;
  /**
   * Whether this pull request task's project ships automatically (the
   * owner's auto policy, src/auto-ship.ts): its reviews record the pull
   * request's head from GitHub when they start and settle.
   */
  autoDelivery?(task: Task): boolean;
  /** The branches your projects protect for this repo: their base branches and their own protected ones (any project). */
  repoBaseBranches?(repo: string): string[];
  /**
   * A project's instructions for its tasks' briefs: the project with this id,
   * else every project that has the repo (none: empty).
   */
  projectInstructions?(projectId: string | null, repo: string | null): string[];
  /** Each agent's subscription usage (the relay's signal); absent: unknown. */
  quotas?: QuotaReader;
  /** Same-account headless refusal: prevent repeated automatic paid starts. */
  usageRefused?(provider: Provider): Promise<void>;
  /** The evidence uploader's source (the bundled one, or fetched from GitHub on this machine). */
  evidence?: EvidenceSource;
  /**
   * Where Clear all keeps its archives of tasks' work (git bundles) on this
   * machine: a folder in the plugin's own data. Absent or null: nowhere
   * durable, so Clear all archives nothing and keeps every task.
   */
  archiveDir?: string | null;
  /** Does a preview link answer? (Tests replace the HTTP check.) */
  checkPreview?(link: string): Promise<PreviewHealth>;
  /** bb Connect's status: worker chats need it (absent: not checked). */
  connect?: ConnectCheck;
  /**
   * The setup checks before work starts (signed in, a plan, the agent's
   * login): throws a setup_required TaskError with the fix. Absent: not checked.
   */
  preflight?(input: PreflightInput): Promise<void>;
  /** Stored projects (a project's sandbox size); absent: none. */
  projects?(): SizedProject[];
  /** The plugin's repo steps in a sandbox (src/sandbox-repos.ts; tests swap in fakes). */
  repos?: RepoSteps;
  /** The bb machine providers this load registered (task chats need their sandbox's); absent: not checked. */
  machineProviders?(): ReadonlySet<string>;
  /** The plan's sandbox sizes from `boat limits` (fresh: read boat now); null: unknown, boat decides. */
  sizePlan?(options?: { fresh?: boolean }): Promise<PlanSize[] | null>;
  /** The same from the newest reading, never waiting (null: none yet). */
  sizePlanNow?(): PlanSize[] | null;
  /** Post a plain message into a chat (a move that ended after its caller stopped waiting). */
  tell?(threadId: string, text: string): Promise<void>;
  /**
   * The note a task's worker gets once with its next prompt after a stop
   * cut off its background work (the watchdog's); absent: none.
   */
  resumeNote?: { peek(taskId: string): Promise<string | null>; sent(taskId: string): Promise<void> };
  /**
   * The plugin suspended a worker machine itself (the idle stop, making
   * room, a stop someone asked for). underWork: background work still ran
   * (the idle stop at its limit). The watchdog tells a planned stop from
   * one that cut work off.
   */
  machineSuspended?(hostId: string, underWork: boolean): void;
  /** The idle stop stopped a headless sandbox whose finished agent's processes still computed (at the 12-hour limit). */
  processesStopped?(sandboxId: string, at: number): void;
  /** The plugin stopped a headless sandbox with nothing computing there (the idle stop, making room): a planned stop. */
  sandboxStopped?(sandboxId: string): void;
  /** Tests: the memory check's cap and the move's poll interval and waits (ms). */
  sizeTiming?: { checkMs?: number; pollMs?: number; stopMs?: number; startMs?: number; reconnectMs?: number };
  /** Tests: how often and how far apart a failed chat turn's event log is read again (ms). */
  steerRetryTiming?: { rereads?: number; rereadMs?: number };
  /**
   * Sandbox wakes (src/wake-pacer.ts, src/wake-retry.ts): every boat resume
   * takes a slot from the account's pacer; an explicit resume starts the
   * sandbox's retry plan over. Absent: resumes go out at once.
   */
  wakes?: {
    pacer: WakePacer;
    forget(sandboxId: string): Promise<void>;
    /** Boat is moving the sandbox to a new node (src/wake-retry.ts): nothing is sent there meanwhile. */
    moving?(sandboxId: string): Promise<boolean>;
  };
}

export interface StartTaskInput {
  /** Explicit owner/operator classification; never inferred from brief text. */
  purpose?: "design" | null;
  macRentalApproval?: MacRentalQuote;
  /** Internal: the owner explicitly selected a task-scoped rental route. */
  macRentalSelected?: boolean;
  /** Internal cancellation binding to an unstarted source rental request. */
  macRentalStart?: { assertCurrent():void; inserted(taskId:string):void };
  /** Internal recovery capability: placement must use this active physical lease only. */
  macRecovery?: { machineId:string; validate(signal:AbortSignal,enrolledHostId?:string):Promise<Sandbox>; assertCurrent():void };
  sandboxSystem?: "linux" | "macos";
  title: string;
  compactTitle?: string | null;
  role: TaskRole;
  brief: string;
  repo?: string | null;
  branch?: string | null;
  baseBranch?: string | null;
  pr?: string | null;
  provider?: Provider | null;
  model?: string | null;
  reasoningEffort?: string | null;
  /** Model tier: picks model and effort for the agent (explicit model/effort win). */
  tier?: Tier | null;
  /** One line on why this tier (logged on the task). */
  reason?: string | null;
  /** The user approved Frontier at max effort. */
  userApproved?: boolean;
  /** The agent is a default (e.g. a review's cross-model pick): use the other one if this is near its limit. */
  flexibleAgent?: boolean;
  /** "new" (default), "same" (parent task's sandbox), or a sandbox id. */
  sandbox?: string | null;
  machineType?: MachineType | null;
  parentTaskId?: string | null;
  orchestratorThreadId?: string | null;
  projectId?: string | null;
  /** The orchestrator's project: defaults repo, base branch, environment and snapshot. */
  project?: OrchestratorProject | null;
  /** boat environment for a new sandbox (default: the project's, then the setting). */
  environment?: string | null;
  /** Saved snapshot for a new sandbox (default: the project's). */
  snapshot?: string | null;
  /** "chat": a task chat; "boat": headless in boat; null: How tasks run and the repo's project decide. */
  runner?: Runner | null;
  /**
   * With runner "chat" for repos the rules don't run as chats: the repos the
   * user was warned about (New task on the Cloud agents page); [] for a task
   * with no repo. null: no warning was confirmed. A UI affordance, not a
   * security boundary: any client of the plugin's RPC can send it.
   */
  confirmUntrustedChat?: string[] | null;
  /** false: no evidence uploader in the sandbox (the test task); default: as the settings say. */
  evidence?: boolean;
  /** Measure the first turn's peak memory and recommend a size (the repo check, the test task). */
  measureMemory?: boolean;
  /** Internal automatic native review binding; never accepted from RPC/tool input. */
  nativeReview?: { source: NativeReviewSource; signal?: AbortSignal; beforeDispatch(reviewTaskId: string): Promise<void> };
  /** Internal durable-queue insertion capability; never accepted from RPC/tool input. */
  queuedStart?: { taskId: string; paidApproved?: boolean; claudePaidContinuation?: boolean; beforeInsert(): Promise<void>; insert(task: Task, save: () => Task, preparedSettings: BoatSettings): Task };
  /** Internal public-new-work quota guard, resolved against the actual chosen agent. */
  subscriptionGuard?: { check(provider: Provider, settings: BoatSettings, runner: Runner): Promise<void>; assertCurrent(): void };
  /** Internal: waiting requests for this same work are settled in its insertion (src/start-queue.ts); never accepted from RPC/tool input. */
  sameWork?: { insert(task: Task, save: () => Task): Task };
  /** Internal: when this start was asked for, before its own checks (a review's source checks); never accepted from RPC/tool input. */
  requestedAt?: string;
  signal?: AbortSignal;
}
/**
 * The start queue's guard for a start outside it (src/start-queue.ts): its
 * insertion settles the waiting requests for its work, and refuses when one
 * started as that work since `since`.
 */
export type StartGuard = (scope: { threadId: string | null; since: string }) => NonNullable<StartTaskInput["sameWork"]>;

export class TaskError extends Error {
  readonly code: string;
  readonly hint: string | undefined;

  constructor(message: string, code: string, hint?: string) {
    super(message);
    this.name = "TaskError";
    this.code = code;
    this.hint = hint;
  }
}

const RESULT_LIMIT = 16_000;
/** The setup checklist's fix for bb Connect, when the connect plugin gives none. */
const CONNECT_FIX = "Turn on bb Connect: sign in with `bb account login`, then run `bb connect on`.";

/** "Your projects don't run tasks on acme/x as chats" (or How tasks run is In boat). */
function lowerFirst(text: string): string {
  return text.charAt(0).toLowerCase() + text.slice(1);
}

function trustText(trust: ChatTrust): string {
  if (trust.workersBoat) return "How tasks run is set to In boat";
  return `Your projects don't run tasks on ${trust.untrustedRepos.join(", ")} as chats`;
}
const USAGE_LIMIT_PATTERN =
  /usage limit|rate[ -]?limit|limit reached|quota|out of credits|credit balance|too many requests|\b429\b|hit your (usage )?limit/i;
/**
 * The provider's own wording for a limit: bb's error text and, when the answer is a harness limit notice, the
 * notice too, so a generic or empty error ("usage limit reached") doesn't lose the notice's "5-hour" or "weekly".
 */
function noticeError(error: string | null | undefined, notice: string | null): string | null {
  return [error, notice].filter((part): part is string => typeof part === "string" && part.trim() !== "").join("\n") || null;
}

const STALE_STARTING_MS = 20 * 60_000;

function slug(text: string): string {
  return (
    text
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 40)
      .replace(/-+$/g, "") || "task"
  );
}

function clip(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max - 1)}…`;
}

/**
 * Snapshot failures in plain words: a missing name, or a plan without saved
 * snapshots (the trial). null: not a snapshot problem.
 */
export function snapshotError(error: unknown, name: string | null): TaskError | null {
  if (!(error instanceof ProviderError)) return null;
  const text = `${error.code ?? ""} ${error.message}`;
  if (error.code === "snapshot_not_found" || (name !== null && /snapshot/i.test(text) && /not found|no saved snapshot/i.test(text))) {
    return new TaskError(
      `There's no saved snapshot "${name ?? "?"}".`,
      "snapshot_not_found",
      "`bb boat sandbox snapshots` lists yours. Fix the project's snapshot in Settings → Plugins → Harbormaster → Projects, or pass another one.",
    );
  }
  if (/snapshot/i.test(text) && (/trial|plan|upgrade|not available|not allowed|requires|payment/i.test(text) || error.status === 402 || error.status === 403)) {
    return new TaskError(
      "Saved snapshots need a paid boat plan; the trial doesn't have them.",
      "snapshots_unavailable",
      "Upgrade with `boat billing plan`, or start without a snapshot (clear it in the project settings).",
    );
  }
  return null;
}

/**
 * Whether a task surely gets a new sandbox (see pickSandbox): not for a
 * named or "same" sandbox, nor for a review that reuses (or may reuse) its
 * task's sandbox.
 */
export function surelyNewSandbox(input: Pick<StartTaskInput, "sandbox" | "role">, parent: Pick<Task, "sandboxId"> | null, settings: Pick<BoatSettings, "reviewSandbox">): boolean {
  const choice = (input.sandbox ?? "").trim();
  if (choice === "new") return true;
  if (choice !== "" && choice !== "auto") return false;
  if (input.role === "review" && parent?.sandboxId) {
    const mode = choice === "auto" ? "auto" : settings.reviewSandbox;
    if (mode === "same" || mode === "auto") return false;
  }
  return true;
}

/** Whether the rules alone may run these repos as a task chat, and the repos they don't. */
export interface ChatTrust {
  trusted: boolean;
  /** Repos no rule runs as task chats (all of them when How tasks run is In boat). */
  untrustedRepos: string[];
  /** How tasks run is In boat: no task becomes a chat on its own. */
  workersBoat: boolean;
}

/**
 * A task chat's sandbox can reach this bb, so the rules allow one only when
 * How tasks run allows chats and every repo the task clones is in a project
 * with Run tasks as chats on (or, outside projects, How tasks run is As chats
 * everywhere). A task with no repo needs only the first. The same rule picks
 * the runner (no --chat), allows --chat without the user's confirm, and sets
 * New task's default, so they never disagree. repoMode: how the projects run
 * a repo's tasks (null: none has it).
 */
export function chatTrust(
  repos: readonly string[],
  settings: Pick<BoatSettings, "workerMode" | "adhocWorkerMode">,
  repoMode: (repo: string) => Runner | null,
): ChatTrust {
  if (settings.workerMode !== "chat") return { trusted: false, untrustedRepos: [...repos], workersBoat: true };
  const untrustedRepos = repos.filter((repo) => (repoMode(repo) ?? settings.adhocWorkerMode) !== "chat");
  return { trusted: untrustedRepos.length === 0, untrustedRepos, workersBoat: false };
}

/** A sandbox named by id (not "", new, same or auto), or null. */
export function namedSandbox(choice: string | null | undefined): string | null {
  const named = (choice ?? "").trim();
  return named === "" || named === "new" || named === "same" || named === "auto" ? null : named;
}

/** The user's confirm (the repos they were warned about) covers every repo the rules don't trust. */
export function confirmCovers(confirmed: readonly string[] | null | undefined, trust: ChatTrust): boolean {
  if (trust.trusted) return true;
  if (confirmed === null || confirmed === undefined) return false;
  const seen = new Set(confirmed.map((repo) => repo.trim().toLowerCase()));
  return trust.untrustedRepos.every((repo) => seen.has(repo.toLowerCase()));
}

/** Where a review runs: push work only in the implementer's sandbox (its commits exist nowhere else). */
export function reviewSandboxFor(parent: Task, requested: string | null): string | null {
  if (parent.delivery !== "push") return requested;
  if (requested === null || requested === "" || requested === "auto" || requested === "new" || requested === "same") return "same";
  if (requested === parent.sandboxId) return requested;
  throw new TaskError(
    `Task ${parent.id}'s commits exist only in its own sandbox (${parent.sandboxId ?? "none"}), so the review runs there.`,
    "invalid_value",
    "Request the review without a sandbox, or with that task's.",
  );
}

/** The shell that (re)starts a preview server; see startPreviewServer. */
export function previewStartScript(repoPath: string, port: number, command: string): string {
  return [
    `cd ${shellQuote(repoPath)} || exit 1`,
    `for pid in $(ss -ltnpH "sport = :${port}" 2>/dev/null | grep -o 'pid=[0-9]*' | cut -d= -f2 | sort -u); do kill "$pid" 2>/dev/null; done`,
    "sleep 1",
    "export __VITE_ADDITIONAL_SERVER_ALLOWED_HOSTS=.on.boat.dev",
    `{ ${command}`,
    `} > /tmp/preview-${port}.log 2>&1`,
  ].join("\n");
}

/** A long final message keeps its start and its report block (cut in the middle). */
export function clipResult(text: string, max = RESULT_LIMIT): string {
  if (text.length <= max) return text;
  const start = Math.max(text.lastIndexOf("=== REPORT ==="), text.lastIndexOf("=== REVIEW ==="));
  if (start === -1) return clip(text, max);
  // The block, plus the fence line before it in a chat.
  const blockStart = text.lastIndexOf("\n", Math.max(0, start - 2)) + 1;
  const tail = text.slice(blockStart);
  if (tail.length >= max - 200) return `…${text.slice(text.length - max + 1)}`;
  const marker = "\n\n…(cut)…\n\n";
  return `${text.slice(0, max - tail.length - marker.length)}${marker}${tail}`;
}

/** What a bb thread event told us about a worker chat. */
export interface ChatHint {
  kind: "idle" | "failed" | "active" | "archived";
  /** The turn's final text (thread.idle). */
  text?: string | null;
  /** bb's error message (thread.failed). */
  error?: string | null;
  /** The thread's updatedAt with the event (epoch ms). */
  at?: number | null;
}

/** A follow-up marker in promptId for chat tasks: when the turn was sent. */
function chatTurnMarker(): string {
  return `chat:${Date.now()}`;
}

function chatSentAt(task: Task): number | null {
  if (!task.promptId?.startsWith("chat:")) return null;
  const at = Number(task.promptId.slice(5));
  return Number.isFinite(at) ? at : null;
}

/** The model id the runner's agent understands. */
function agentModel(runner: Runner, provider: Provider, model: string | null): string | null {
  return runner === "chat" ? bbModelId(provider, model) : boatModelId(provider, model);
}

/** Effort levels above max exist only in bb's agents, each for one of them. */
function agentEffort(runner: Runner, provider: Provider, effort: string | null): string | null {
  if (runner === "boat") return boatEffort(effort);
  const owner = effortAgent(effort);
  if (owner !== null && owner !== provider) {
    throw new TaskError(
      `"${effort}" is a ${owner === "claude" ? "Claude Code" : "Codex"} level; ${provider === "claude" ? "Claude's is ultracode" : "Codex's is ultra"}.`,
      "invalid_effort",
      "Pick the model preset and let the plugin choose, or use the level of the agent that runs the task.",
    );
  }
  return effort;
}

/** "Build · opus-5-5 · xhigh — reason" for task history. */
function modelLine(tier: string | null, model: string | null, effort: string | null, reason: string | null): string {
  const summary = tierSummary(tier, model, effort) || "boat's default model";
  return reason ? `${summary} — ${reason}` : summary;
}

/** Frontier at max effort costs about 2.5× Deep; it needs the user's explicit OK. */
function assertFrontierAllowed(tiers: TierMap, tier: Tier | null, model: string | null, effort: string | null, approved: boolean): void {
  if (approved || !needsFrontierApproval(tiers, tier, model, effort)) return;
  throw new TaskError(
    `Frontier models at ${effort} need the user's approval (${model ?? "frontier"} · ${effort}).`,
    "frontier_needs_approval",
    "Use Frontier at xhigh (its default), or ask the user first and then pass user_approved (--user-approved). Max, Ultracode and Ultra all need the OK.",
  );
}

/** The Hard stop setting within the plan's auto-stop cap (none known when boat can't be read: boat's refusal then names it). */
function ttlSeconds(settings: BoatSettings, limits: Limits | null): number {
  return Math.round(autoStopHours(settings.sandboxTtlHours, limits?.autoStopCapHours ?? null) * 3600);
}

/**
 * The configured model for a provider, or null for boat's dashboard default.
 * Models are provider-specific: never send a Claude model id to Codex.
 */
export function defaultModelFor(provider: Provider, settings: BoatSettings): string | null {
  if (provider === settings.implementProvider && settings.implementModel.trim() !== "") return settings.implementModel.trim();
  if (provider === settings.reviewProvider && settings.reviewModel.trim() !== "") return settings.reviewModel.trim();
  return null;
}

/** States a sandbox passes through on its way up or down. */
export const TRANSITIONAL_STATES = new Set(["provisioning", "starting", "stopping", "archiving", "resuming", "pending"]);
const TRANSITION_WAIT_MS = 120_000;
/** The trim before the stop that makes room for new work, inside the slot lock (src/disk-trim.ts). */
export const SLOT_TRIM_TIMEOUT_MS = 20_000;

/**
 * boat resumes it: stopped or archived, or a resume that failed (boat's state
 * "error" with "Resume failed: …", its snapshot still there).
 */
export function resumable(sandbox: Pick<Sandbox, "state" | "error">): boolean {
  return sandbox.state === "stopped" || sandbox.state === "archived" || (sandbox.state === "error" && /resume failed|restore/i.test(sandbox.error ?? ""));
}
/** How long a turn may look finished in one endpoint but not the other. */
const SETTLE_MS = 30_000;
/**
 * A sandbox GitHub login with less than this left is renewed before a ship
 * (where a resume renews it): the ship's checks and hold run before its push.
 * Work that needs GitHub checks it with this much left too (a turn runs a while).
 */
const GITHUB_LOGIN_MARGIN_MS = 45 * 60_000;
/** A stop to renew a sandbox's GitHub login is waited for this long, then the resume follows. */
const RENEW_STOP_WAIT_MS = 5 * 60_000;
/** How long a `boat ps` reading of a sandbox is reused. */
const PROCESS_CHECK_MS = 5 * 60_000;
/** How often the sweep looks for project sources Boat added that nothing needs (the first sweep after a start always does). */
const SOURCE_SWEEP_MS = 10 * 60_000;

/** What `boat ps` says of a headless sandbox whose agent has finished. */
export type Computing = "busy" | "maybe" | "no";

/** A move to a chat whose task was closed or changed meanwhile. */
class MoveCancelled extends Error {
  readonly why: "closed" | "changed" | "unloaded";
  constructor(why: "closed" | "changed" | "unloaded") {
    super(
      why === "closed" ? "The task was closed during the move." : why === "unloaded" ? "bb stopped the plugin during the move." : "The task changed during the move.",
    );
    this.why = why;
    this.name = "MoveCancelled";
  }
}

/** Turn states after which a headless turn is over. */
const TERMINAL_PROMPT = new Set(["finished", "failed", "interrupted", "cancelled"]);
/** Move blockers that won't change on their own: the task's page shows no Continue as a chat for them. */
const MOVE_NEVER = new Set(["sandbox_lent", "sandbox_runs_bb", "review_shares_sandbox"]);
/** The task page's fixes where the CLI's name flags the page doesn't have. */
const PAGE_MOVE_HINTS: Record<string, string> = {
  sandbox_gone: "Start a new task instead.",
  sandbox_lent: "Start a new task with Run as a chat instead.",
  sandbox_runs_bb: "Start a new task with Run as a chat instead.",
};
/** A headless turn the sweep settled as cut off (its sandbox stopped mid-turn): boat's log never finishes it. */
const CUT_OFF_ERROR = "The turn stopped without finishing";
/** Events that start a turn (a failover continues the turn it hands over). */
const HANDOVER_TURN_STARTS = new Set(["dispatched", "followup", "followup-switch", "moved-to-chat"]);

/** Whether a headless task can continue as a task chat now (Continue as a chat on its page). */
export interface ChatMoveStatus {
  /** False: no button (a task chat already, closed, never dispatched, or no task chats on this bb). */
  offered: boolean;
  /** Why not now, with the fix. */
  blocked: { code: string; message: string; hint: string | null } | null;
  /** The rules don't run this task as a chat: the dialog warns and asks for a confirm. */
  untrusted: boolean;
  /** The repos the warning names (all of them with How tasks run In boat). */
  untrustedRepos: string[];
  /** Of those, the ones other tasks ran in this sandbox before (not this task's own). */
  otherRepos: string[];
  /** How tasks run is In boat. */
  workersBoat: boolean;
  /** bb already runs on the sandbox (no install). */
  hasMachine: boolean;
  /** The sandbox is stopped; it starts first. */
  sandboxStopped: boolean;
  /** A move is running now. */
  moving: boolean;
  /** The last try failed and nothing happened since (its history text). */
  lastFailure: string | null;
}

class DispatchCancelled extends Error {
  constructor() {
    super("The task was closed while it was being dispatched.");
    this.name = "DispatchCancelled";
  }
}

/** How long a sandbox's GitHub login has left (ms): 0 when GitHub refuses it, Infinity when nothing says when it ends. */
function loginLeft(login: { valid: boolean | null }, expiresAt: string | null): number {
  if (login.valid === false) return 0;
  const at = expiresAt === null ? Number.NaN : Date.parse(expiresAt);
  return Number.isFinite(at) ? at - Date.now() : Number.POSITIVE_INFINITY;
}

/** A task chat at work: a turn, queued messages (a follow-up, a provider retry), background agents or bb workflows. */
function chatBusy(state: ChatState): boolean {
  return (state.status !== "idle" && state.status !== "error") || state.queued > 0 || state.backgroundAgents > 0 || (state.workflows ?? 0) > 0;
}

/** "14:05" for an ISO time, in UTC. */
function utcClock(iso: string): string {
  return new Date(iso).toUTCString().slice(17, 22);
}

function delay(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal?.aborted) return resolve();
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

/** Personal chats get a personal workspace and need no project source. */
function isPersonalProject(projectId: string | null): boolean {
  return projectId === null || projectId === PERSONAL_PROJECT;
}

/** What readHeadsAwake found: the heads (null: unread), and whether it had to wake the sandbox. */
export interface HeadsRead {
  heads: RepoHead[] | null;
  stopped: boolean;
  woke: boolean;
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export class BoatService {
  private readonly codexHealth = createCodexHealthCheck();
  /** Last observed sandbox state; views never start or resume a sandbox. */
  private readonly observedSandboxStates = new Map<string, string>();
  private credentialNoticeSnapshot = "";
  private readonly settlingReviews = new Set<string>();

  publicStatus(task: Task, context: StatusContext = {}): TaskPublicStatus {
    const notice=ownMacTaskNotice(this.store,task);
    const cleanup=this.sandboxProviders.all.find(p=>p.id==="ownmac")?.ownMacCleanup?.();
    if(task.sandboxId && cleanup?.taskIds.includes(task.sandboxId))return {status:"needs-you",label:"Logins left behind",tone:"danger",reason:"Your Mac is automatically paused for new tasks until Check again passes.",needsYou:true,moving:false};
    if(task.status==="failed" && notice && (notice.offer || notice.offers) && !notice.replacementId && notice.answer!=="failed")return {status:notice.answer==="wait" || notice.answer==="queue"?"stopped":"needs-you",label:notice.answer==="wait"?"Waiting for your Mac":"Waiting for your choice",tone:notice.answer==="wait" || notice.answer==="queue"?"neutral":"attention",reason:notice.answer==="queue"?"Kept queued. Nothing will start until you choose a route.":"Nothing was rented. Choose a route for this Mac task.",needsYou:notice.answer!=="wait" && notice.answer!=="queue",moving:false};
    if (task.status==="failed" && task.turns===0 && ["instabox","scaleway","ownmac"].includes(task.sandboxProvider ?? "")) {
      const code=this.store.history({taskId:task.id,limit:30}).events.find(e=>e.kind==="stopped" && e.cause)?.cause ?? "provider_failed";
      const card=providerFailureCard({code,provider:task.sandboxProvider!,mac:task.sandboxSystem==="macos",released:false,canRetry:false},task.error ?? "");
      if(card) return {status:card.tone==="owner" ? "needs-you" : card.tone==="neutral" ? "stopped" : "broken",label:card.title,tone:card.tone==="owner" ? "attention" : card.tone==="neutral" ? "neutral" : "danger",reason:card.body,needsYou:card.tone!=="neutral",moving:false};
    }
    if (task.status === "done" && this.isNativeChat(task) && this.store.latestEvent(task.id, "shipped") === null && this.store.latestEvent(task.id, "merged") === null) return {
      status: "stopped", label: "Closed", tone: "neutral", reason: "Closed without shipping.", needsYou: false, moving: false,
    };
    const decision = this.store.decisions({ statuses: ["open"] }).find((entry) => entry.taskIds.includes(task.id));
    const reviewOpen = this.store.list({ parentTaskId: task.id, statuses: ["starting", "running"], limit: 100 }).some((entry) => entry.role === "review");
    const orchestrators = this.store.orchestratorThreadIds().current;
    return resolveTaskStatus(task, {
      ready: isReady(task, this.store.list({ parentTaskId: task.id, limit: 100 }), (entry) => reviewState(this.store.latestEvent(entry.id, "review")?.text), (id) => orchestrators.has(id)),
      latestReview: reviewState(this.store.latestEvent(task.id, "review")?.text),
      reviewOpen,
      ...this.sizes.statusContext(task),
      sandboxState: task.sandboxId === null ? null : this.observedSandboxStates.get(task.sandboxId),
      needsYou: decision !== undefined,
      reason: decision?.question,
      retrying: this.isAutoRetryTurn(task),
      ...context,
    });
  }

  /** A review belongs below the task, including handovers and explicit moves. */
  private parentChat(task: Task): string | null {
    return task.role === "review" && task.parentTaskId !== null
      ? this.store.get(task.parentTaskId)?.threadId ?? task.orchestratorThreadId
      : task.orchestratorThreadId;
  }

  private chatTitle(task: Task, provider = task.provider): string {
    return task.role === "review" ? `${AGENT_NAME[provider]} reviewing…` : task.title;
  }

  /** Save a verdict exactly once and retire only the review chat, never its sandbox. */
  private async settleReview(task: Task, verdict: string): Promise<void> {
    if (task.role !== "review" || task.parentTaskId === null) return;
    if (this.settlingReviews.has(task.id)) return;
    this.settlingReviews.add(task.id);
    try {
      const marker = taskMarker("review", task.id);
      let publicationVerdict = verdict;
      const bound = this.store.latestEvent(task.id, "native-review-source");
      if (bound) {
        const parsed = (() => { try { return nativeReviewSourceSchema.safeParse(JSON.parse(bound.text)); } catch { return null; } })();
        if (!parsed?.success) publicationVerdict = "outdated";
        else {
          const source = parsed.data;
          const current = this.store.get(source.taskId);
          if (source.taskId !== task.parentTaskId || !current || reviewGeneration(current) !== source.generation) publicationVerdict = "outdated";
          else {
            const facts = await getPullRequest(source.repo, source.prUrl, this.hooks.lifecycle).catch(() => null);
            if (this.hooks.lifecycle.aborted) return;
            const after = this.store.get(source.taskId);
            if (!facts || facts.head !== source.head || facts.base !== source.base || !after || reviewGeneration(after) !== source.generation) publicationVerdict = "outdated";
          }
        }
      }
      const publication = `${task.turns}:${publicationVerdict}`;
      let changed = false;
      if (this.store.latestEvent(task.id, "review-published")?.text !== publication) {
        const parent = this.store.get(task.parentTaskId);
        // What an approving review recorded, for auto delivery (src/auto-ship.ts)
        // and Team's standing ship grants: the head it saw (the plugin reads
        // it, never the agent) and the checks its CHECKS line says it ran.
        if (publicationVerdict === "approve" && parent?.delivery === "push") {
          const reviewed = await this.reviewedHeads(task, parent);
          if (this.hooks.lifecycle.aborted) return;
          this.store.addEvent(parent.id, "review-head", JSON.stringify({ reviewId: task.id, ...reviewed, checks: parseChecks(task.result ?? "") }));
        }
        if (publicationVerdict === "approve" && parent?.delivery === "pr" && parent.repo !== null && parent.prUrl !== null && this.store.latestEvent(task.id, "review-pr-start") !== null) {
          const reviewed = await this.reviewedPullRequest(task, parent);
          if (this.hooks.lifecycle.aborted) return;
          this.store.addEvent(parent.id, "review-head", JSON.stringify({ reviewId: task.id, heads: null, ...reviewed, checks: parseChecks(task.result ?? "") }));
        }
        this.store.addEvent(task.parentTaskId, "review", `Review ${task.id}: ${publicationVerdict}`);
        // A passive timeline append is not available in this SDK. The Task tab
        // and notifications can render this marker without starting an agent.
        this.store.addEvent(task.parentTaskId, "review-card", `${marker}\n${publicationVerdict}`);
        this.store.addEvent(task.id, "review-published", publication);
        changed = true;
      }
      if (task.threadId !== null && this.hooks.chat !== undefined && this.store.latestEvent(task.id, "review-archived")?.text !== task.threadId) {
        try {
          await this.hooks.chat.archive(task.threadId);
          await this.hooks.chat.stop(task.threadId);
          this.store.addEvent(task.id, "review-archived", task.threadId);
          changed = true;
        } catch (error) {
          this.hooks.log.warn(`archive review ${task.id}: ${errorText(error)}`);
        }
      }
      if (changed) this.hooks.changed([task.id, task.parentTaskId]);
    } finally {
      this.settlingReviews.delete(task.id);
    }
  }
  private sweeping: Promise<void> | null = null;
  private delivering: Promise<void> | null = null;
  /** Serializes capacity checks with the create/resume that follows them. */
  private slotQueue: Promise<unknown> = Promise.resolve();
  /** Sandboxes some in-flight dispatch is about to use; never stopped to free a slot. */
  private readonly claims = new Map<string, number>();
  /** In-flight dispatches, so closing a "starting" task can stop them. */
  private readonly dispatches = new Map<string, AbortController>();
  /** When a turn first looked finished without a terminal status. */
  private readonly settling = new Map<string, number>();
  /** Moves to a task chat in flight (Continue as a chat): closing the task aborts one. */
  private readonly moves = new Map<string, { controller: AbortController; done: Promise<unknown>; sandboxId: string }>();
  /** Follow-ups being sent, per task: a move refuses while one runs, and the other way round. */
  private readonly sending = new Map<string, number>();

  /** Which sandbox provider each project's new work and each task's sandbox use (src/providers/registry.ts). */
  readonly sandboxProviders: ProviderRegistry;
  readonly store: TaskStore;
  private readonly hooks: ServiceHooks;
  private startGuard: StartGuard | null = null;
  /** Sandbox sizes and memory (src/sandbox-size.ts). */
  readonly sizes: SandboxSizes;
  /** Checkout, GitHub login and ship in a sandbox, over its provider's exec (src/sandbox-repos.ts). */
  readonly repos: RepoSteps;

  /** `providers`: the registry, or the boat client alone (boat.dev, the only provider so far). */
  constructor(providers: ProviderSource, store: TaskStore, hooks: ServiceHooks) {
    this.sandboxProviders = providerRegistry(providers);
    this.store = store;
    this.hooks = hooks;
    this.repos = hooks.repos ?? SANDBOX_REPOS;
    this.sizes = new SandboxSizes({
      sandboxProvider: (sandboxId) => this.sandboxProvider(sandboxId),
      store,
      hooks,
      settings: () => this.settings(),
      claim: (sandboxId) => this.claim(sandboxId),
      // A move to a task chat holds the sandbox too (bb is being installed there).
      claimed: (sandboxId) => this.claims.has(sandboxId) || this.isMovingSandbox(sandboxId),
      bringUp: (sandboxId, signal) => this.ensureRunning(sandboxId, signal),
      markSuspended: (hostId) => this.suspendedHosts.add(hostId),
      markResumed: (hostId) => this.suspendedHosts.delete(hostId),
      followup: (id, message, options) => this.followup(id, message, options),
      refresh: (id) => this.refreshChatTask(id),
      deliverPending: () => this.deliverPending(),
    });
  }

  settings(): Promise<BoatSettings> {
    return this.hooks.settings();
  }

  /**
   * The default provider, under the name it had before there were providers
   * (tests stub its members). Ask `sandboxProviders` for a task's or a project's.
   */
  get boat(): SandboxProvider {
    return this.sandboxProviders.default;
  }

  /**
   * The provider a task's sandbox is on, or a sandbox id's: the one its tasks
   * recorded, else (a sandbox no task has, typed by the user) by the id's
   * shape. Today always boat.dev; a provider that isn't enabled refuses.
   */
  sandboxProvider(of: Pick<Task, "sandboxProvider"> | string): SandboxProvider {
    if (typeof of !== "string") return this.sandboxProviders.forTask(of);
    const recorded = this.store.sandboxProviderOf(of);
    return recorded === null ? this.sandboxProviders.forSandbox(of) : this.sandboxProviders.forTask({ sandboxProvider: recorded });
  }

  /**
   * Ask every enabled provider (the default first), for account-wide reads:
   * one that fails leaves the others' answers in, and is named in `failed`.
   * With one provider (boat.dev alone) its error is thrown as it always was;
   * so is the first one when every provider fails.
   */
  async eachProvider<T>(read: (provider: SandboxProvider) => Promise<T>): Promise<{ results: { provider: SandboxProvider; value: T }[]; failed: { provider: SandboxProvider; error: unknown }[] }> {
    const providers = this.sandboxProviders.enabled;
    if (providers.length === 1) return { results: [{ provider: providers[0]!, value: await read(providers[0]!) }], failed: [] };
    const settled = await Promise.allSettled(providers.map((provider) => read(provider)));
    const results: { provider: SandboxProvider; value: T }[] = [];
    const failed: { provider: SandboxProvider; error: unknown }[] = [];
    settled.forEach((outcome, index) => {
      const provider = providers[index]!;
      if (outcome.status === "fulfilled") results.push({ provider, value: outcome.value });
      else failed.push({ provider, error: outcome.reason });
    });
    if (results.length === 0) throw failed[0]!.error;
    return { results, failed };
  }

  /**
   * Every enabled provider's sandboxes (all: stopped ones too), each with its
   * provider's id. A provider that can't be read is left out (`failed`): its
   * sandboxes are unknown this time, never gone.
   */
  async listSandboxes(options: { all?: boolean; signal?: AbortSignal } = {}): Promise<{ sandboxes: (Sandbox & { provider: string })[]; failed: { provider: string; error: string }[] }> {
    const { results, failed } = await this.eachProvider((provider) => provider.list(options.all === undefined ? { signal: options.signal } : { all: options.all, signal: options.signal }));
    return {
      sandboxes: results.flatMap(({ provider, value }) => value.map((sandbox) => ({ ...sandbox, provider: provider.id }))),
      failed: failed.map(({ provider, error }) => ({ provider: provider.id, error: errorText(error) })),
    };
  }

  /**
   * Where a new task's sandbox runs: the named sandbox's provider, its
   * parent's, else its project's Runs on (the stored project, by id or main
   * repo, never what an orchestrator's metadata says; none: boat.dev). A
   * project on a provider that isn't on can't start work anywhere else.
   */
  private providerForNewTask(input: Pick<StartTaskInput, "sandbox" | "sandboxSystem">, parent: Task | null, projectId: string | null, repo: string | null): SandboxProvider {
    const named = namedSandbox(input.sandbox);
    if (named !== null) return this.sandboxProvider(named);
    if (parent !== null) return this.sandboxProvider(parent);
    const project = governingProject(this.hooks.projects?.() ?? [], projectId, repo);
    let provider = this.sandboxProviders.forProject(project);
    const known = this.sandboxProviders.all.find(candidate => candidate.id === provider.id);
    const macIntent = input.sandboxSystem === "macos" || (input.sandboxSystem == null && (project?.sandboxSystem === "macos" || known?.caps.os === "macos"));
    if (macIntent && known && canHostMac(known)) provider = known;
    if (this.sandboxProviders.get(provider.id) === null && !macIntent) {
      throw new TaskError(
        `${project?.name ?? "This project"} runs on ${provider.displayName}, which isn't turned on, so its task can't start.`,
        "provider_unavailable",
        `Turn ${provider.displayName} on (\`bb boat config set ${provider.id}Enabled true\`) and add its API key in bb's settings for this plugin, or run the project on boat.dev (\`bb boat config runs-on ${project?.id ?? "<project>"} boat\`).`,
      );
    }
    if (input.sandboxSystem === "macos" && project?.sandboxProvider == null && !canHostMac(provider)) {
      const enabled = this.sandboxProviders.enabled;
      const candidate = enabled.find(p=>p.id === "ownmac") ?? enabled.find(p => (p.caps.systems ?? [p.caps.os]).includes("macos")) ?? enabled.find(canHostMac);
      if (!candidate) throw new TaskError("No enabled provider can host Mac tasks. Choose a Mac provider in Runs on.", "provider_unavailable");
      provider = candidate;
    }
    return provider;
  }

  /**
   * The bb machine provider for a task chat on this task's sandbox: boat.dev's
   * by default (nothing to say), else its provider's. A provider whose
   * machines bb doesn't offer (no enrollment, or not registered at this load)
   * refuses with what to do.
   */
  private machineProviderFor(task: Pick<Task, "sandboxProvider">): { machineProviderId?: string } {
    const provider = this.sandboxProvider(task);
    if (provider.id === DEFAULT_PROVIDER_ID) return {};
    const id = provider.machine?.id;
    if (id === undefined || this.hooks.machineProviders?.().has(id) === false) {
      throw new TaskError(
        `Task chats on ${provider.displayName} aren't available yet: bb offers its machines once the plugin reloads with it turned on.`,
        "provider_unavailable",
        "Reload the plugin (`bb plugin reload boat`), or start the task headless (--headless).",
      );
    }
    return { machineProviderId: id };
  }

  private withSlotLock<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.slotQueue.then(fn, fn);
    this.slotQueue = run.catch(() => undefined);
    return run;
  }

  private claim(sandboxId: string): () => void {
    this.claims.set(sandboxId, (this.claims.get(sandboxId) ?? 0) + 1);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const left = (this.claims.get(sandboxId) ?? 1) - 1;
      if (left <= 0) this.claims.delete(sandboxId);
      else this.claims.set(sandboxId, left);
    };
  }

  // -------------------------------------------------------------------------
  // Capacity

  /**
   * Room for one more sandbox on a provider: `free` for a new one. `resume`:
   * room to start one the provider already keeps, where that differs (a
   * provider whose plan limit counts stopped machines too: only Sandboxes at
   * once applies, to the ones running).
   */
  async capacity(signal?: AbortSignal, forSandbox?: string, given?: SandboxProvider): Promise<{
    limits: Limits | null;
    active: Sandbox[];
    cap: number | null;
    free: number | null;
    resume?: { cap: number | null; free: number | null };
  }> {
    const settings = await this.settings();
    const sandboxProvider = given ?? (forSandbox === undefined ? this.sandboxProviders.default : this.sandboxProvider(forSandbox));
    const [limits, sandboxes] = await Promise.all([
      sandboxProvider.capacity(signal).catch(() => null),
      sandboxProvider.list({ signal }),
    ]);
    const active = sandboxes.filter((sandbox) => ACTIVE_STATES.has(sandbox.state));
    const planCap = limits?.maxActiveSandboxes ?? null;
    const userCap = settings.maxActiveSandboxes > 0 ? settings.maxActiveSandboxes : null;
    const cap =
      planCap === null ? userCap : userCap === null ? planCap : Math.min(planCap, userCap);
    if (sandboxProvider.caps.concurrencyUnit === "kept-sandboxes") {
      // The plan counts every machine the provider keeps (a create adds one, a resume none);
      // Sandboxes at once counts the ones running, as it says.
      const running = active.length + this.sizes.reservedSlots(active, forSandbox, sandboxProvider.id);
      const planFree = planCap === null ? null : Math.max(0, planCap - Math.max(limits?.activeSandboxes ?? 0, active.length));
      const userFree = userCap === null ? null : Math.max(0, userCap - running);
      const free = planFree === null ? userFree : userFree === null ? planFree : Math.min(planFree, userFree);
      return { limits, active, cap, free, resume: { cap: userCap, free: userFree } };
    }
    // boat's own count also covers sandboxes the list can miss while they provision.
    // A sandbox stopped for a move to another size keeps its slot (sizes).
    const used = Math.max(active.length, limits?.activeSandboxes ?? 0) + this.sizes.reservedSlots(active, forSandbox, sandboxProvider.id);
    return { limits, active, cap, free: cap === null ? null : Math.max(0, cap - used) };
  }

  /**
   * Make room for one more sandbox. Call only inside withSlotLock. Stops the
   * least recently used plugin-created sandbox whose tasks are all waiting
   * (their conversations survive the stop and resume on follow-up).
   */
  /**
   * paidStart: the user allowed a paid extra start (`bb boat sandbox wake --allow-paid-start`), so used-up included starts don't refuse it.
   * sandboxProvider: where the sandbox goes (default: the sandbox's own, else the default provider).
   */
  private async ensureSlot(signal?: AbortSignal, forSandbox?: string, options: { paidStart?: boolean; sandboxProvider?: SandboxProvider } = {}): Promise<{ limits: Limits | null; stopped: string | null }> {
    const settings = await this.settings();
    const room = await this.capacity(signal, forSandbox, options.sandboxProvider);
    const { limits, active } = room;
    // A resume (forSandbox) of a machine the provider already counts adds none to its plan's limit.
    const resumingKept = forSandbox !== undefined && room.resume !== undefined;
    const { cap, free } = resumingKept ? room.resume! : room;
    if (limits?.checkoutRequired) {
      throw new TaskError(
        "Your boat.dev account has no plan yet, so it can't start sandboxes.",
        "setup_required",
        "Start a boat plan (7-day trial, card required): run `boat billing plan 20` or open https://boat.dev/dashboard.",
      );
    }
    const onBoat = (options.sandboxProvider ?? (forSandbox === undefined ? this.sandboxProviders.default : this.sandboxProvider(forSandbox))).id === DEFAULT_PROVIDER_ID;
    if (limits !== null && !limits.canStart && !resumingKept) {
      if (!onBoat) {
        const name = (options.sandboxProvider ?? this.sandboxProvider(forSandbox ?? "")).displayName;
        throw new TaskError(`${name} will not start a machine right now${limits.blockedReason ? `: ${limits.blockedReason}` : ""}.`, "provider_start_blocked");
      }
      throw new TaskError(
        `boat will not start a sandbox right now${limits.blockedReason ? `: ${limits.blockedReason}` : ""}.`,
        "boat_start_blocked",
        "Run `boat limits --all` for details, or start a bigger plan (`boat billing plan`).",
      );
    }
    if (options.paidStart !== true && (limits?.startsLeftToday === 0 || limits?.startsLeftThisHour === 0)) {
      throw new TaskError(
        "The boat start limit is used up for now.",
        "boat_start_limit",
        "Wait for the window to roll over, reuse a sandbox with --sandbox <id>, or upgrade the plan (`boat billing plan`).",
      );
    }
    if (free === null || free > 0) return { limits, stopped: null };
    // Where a stopped sandbox still counts (Instabox), stopping one makes no room.
    const stopFreesSlot = (options.sandboxProvider ?? (forSandbox === undefined ? this.sandboxProviders.default : this.sandboxProvider(forSandbox))).caps.concurrencyUnit === "sandboxes";
    if (settings.freeSlotsWhenFull && stopFreesSlot) {
      const candidates = active
        .filter((sandbox) => !this.claims.has(sandbox.id) && this.store.pluginOwnsSandbox(sandbox.id))
        .map((sandbox) => {
          const tasks = this.store.liveSandboxTasks(sandbox.id);
          const busy = tasks.some((task) => task.status === "running" || task.status === "starting");
          const lastTouched = tasks.reduce((latest, task) => (task.updatedAt > latest ? task.updatedAt : latest), "");
          return { sandbox, tasks, busy, lastTouched };
        })
        // A kept worker machine (no open task) is bb's: leave it alone.
        .filter((entry) => !entry.busy && entry.sandbox.state !== "running")
        .filter((entry) => entry.tasks.some((task) => task.runner === "chat") || !this.store.isChatMachineSandbox(entry.sandbox.id))
        // Sandboxes with a live preview go last: the user may be looking at it.
        .sort(
          (a, b) =>
            Number(this.hasLivePreview(a.sandbox.id)) - Number(this.hasLivePreview(b.sandbox.id)) || a.lastTouched.localeCompare(b.lastTouched),
        );
      // Work the tasks don't show keeps a sandbox on: another chat on its machine,
      // background work there, or (headless) processes the finished agent left
      // computing, even after one reading. None left to stop: the limit says so.
      let victim: (typeof candidates)[number] | undefined;
      for (const entry of candidates) {
        if (await this.machineBusy(entry.tasks)) continue;
        if (!entry.tasks.some((task) => task.runner === "chat") && (await this.processesBusy(entry.sandbox.id)) !== "no") continue;
        victim = entry;
        break;
      }
      if (victim !== undefined) {
        // A worker chat's machine is suspended through bb, which resumes it on the next message.
        const hostId = victim.tasks.find((task) => task.runner === "chat" && task.hostId !== null)?.hostId ?? null;
        if (hostId !== null && this.hooks.chat !== undefined) {
          await this.hooks.chat.suspendMachine(hostId);
          this.suspendedHosts.add(hostId);
          this.hooks.machineSuspended?.(hostId, false);
        } else {
          // Inside the slot lock: a shorter trim, so creates and resumes wait at most 20 s for it.
          await this.trimBeforeStop(victim.sandbox.id, signal, victim.sandbox.state, SLOT_TRIM_TIMEOUT_MS);
          await this.sandboxProvider(victim.sandbox.id).stop(victim.sandbox.id, signal);
          this.hooks.sandboxStopped?.(victim.sandbox.id);
        }
        for (const task of victim.tasks) {
          this.store.addEvent(task.id, "sandbox-stopped", "Sandbox stopped to make room for new work; it resumes on follow-up.");
        }
        this.hooks.changed(victim.tasks.map((task) => task.id));
        return { limits, stopped: victim.sandbox.id };
      }
    }
    const names = active.map((sandbox) => `${sandbox.id}${sandbox.name ? ` (${sandbox.name})` : ""}`).join(", ");
    throw new TaskError(
      resumingKept ? `All ${cap} sandboxes Sandboxes at once allows are running: ${names}.` : `All ${cap} sandboxes your limit allows are in use: ${names}.`,
      "boat_at_capacity",
      onBoat
        ? "Close finished tasks (`bb boat task close <id>`), stop a sandbox (`bb boat sandbox stop <id>`), reuse one with --sandbox <id>, or raise the limit by upgrading (`boat billing plan`)."
        : "Close finished tasks (`bb boat task close <id>`) so their sandboxes are deleted, reuse one with --sandbox <id>, or raise Sandboxes at once.",
    );
  }

  // -------------------------------------------------------------------------
  // Sandboxes

  async createSandbox(options: {
    name: string;
    type?: MachineType | null;
    /** boat environment; null/undefined uses the plugin setting (else boat's default). */
    environment?: string | null;
    /** Saved snapshot to start from (`boat new --from`). */
    snapshot?: string | null;
    /** Route git through the base-branch push guard (worker sandboxes). */
    gitGuard?: boolean;
    /** Where it goes (default: the default provider). */
    sandboxProvider?: SandboxProvider;
    system?: "linux" | "macos";
    macCostLimit?: MacRentalQuote;
    allocateOnly?: boolean;
    /** Internal source-request guard, checked after awaits and before allocation. */
    assertCurrent?: () => void;
    signal?: AbortSignal;
  }): Promise<Sandbox> {
    const settings = await this.settings();
    const sandboxProvider = options.sandboxProvider ?? this.sandboxProviders.default;
    // Named environments are boat.dev's: another provider's sandboxes start without one.
    const environment = sandboxProvider.caps.environments ? options.environment || settings.environment || null : null;
    // Signed in, with a plan that can start one: a broken setup costs no start.
    await this.hooks.preflight?.({ newSandbox: true, environment, ...(sandboxProvider.id === DEFAULT_PROVIDER_ID ? {} : { provider: sandboxProvider.id }) });
    if (environment !== null) await this.assertEnvironment(sandboxProvider, environment, options.signal);
    return this.withSlotLock(async () => {
      const { limits } = await this.ensureSlot(options.signal, undefined, { sandboxProvider });
      // This guard is outside create error classification: cancellation before
      // the provider call has no unknown allocation outcome.
      options.signal?.throwIfAborted();
      options.assertCurrent?.();
      // Snapshot errors in plain words, only when a snapshot was asked for.
      const plain = (error: unknown) => (options.snapshot ? snapshotError(error, options.snapshot) : null) ?? error;
      try {
        const create = options.allocateOnly && sandboxProvider.allocate ? sandboxProvider.allocate.bind(sandboxProvider) : sandboxProvider.create.bind(sandboxProvider);
        return await create({
          name: options.name,
          macCostLimit:options.macCostLimit,
          ...(options.system ? { system: options.system } : {}),
          type: options.type ?? settings.machineType,
          environment,
          snapshot: options.snapshot ?? null,
          // git uses the plugin's hooks (base-branch guard) whatever the repo configures.
          gitGuard: options.gitGuard !== false,
          // Over the plan's auto-stop cap, the provider tries once more at the cap.
          ttlSeconds: ttlSeconds(settings, limits),
          signal: options.signal,
        });
      } catch (error) {
        const code = (error as {code?:string}).code;
        const rejected = ["creation_rejected","no_capacity","at_capacity","quota_exceeded","key_missing","unauthorized","unauthenticated","template_not_allowed","spec_not_allowed","unsupported","size_unavailable","instabox_not_found","instabox_spawn_failed"].includes(code ?? "");
        if (options.system === "macos" && !sandboxProvider.classifiesCreateErrors && !rejected && code !== "creation_unknown" && code !== "creation_allocated") throw new ProviderError(`${sandboxProvider.displayName} create outcome is unknown. Check its machines before retrying; Harbormaster will not rent another Mac.`,{code:"creation_unknown"});
        throw plain(error);
      }
    });
  }

  private environmentCache: { at: number; provider: string; names: string[] } | null = null;

  /** Fail early, with a fix, when a project's boat environment doesn't exist. */
  private async assertEnvironment(sandboxProvider: SandboxProvider, name: string, signal?: AbortSignal): Promise<void> {
    if (this.environmentCache === null || this.environmentCache.provider !== sandboxProvider.id || Date.now() - this.environmentCache.at > 60_000) {
      try {
        this.environmentCache = { at: Date.now(), provider: sandboxProvider.id, names: await sandboxProvider.environments(signal) };
      } catch {
        return; // Let `boat new` report it.
      }
    }
    if (this.environmentCache.names.includes(name)) return;
    this.environmentCache = null;
    throw new TaskError(
      `The boat environment "${name}" doesn't exist yet.`,
      "environment_missing",
      `Create it on boat.dev (Dashboard → Environment → +) or with \`boat env new ${name}\`, or clear the project's environment to use your default.`,
    );
  }

  /**
   * Before a stop Boat makes on purpose: give boat.dev back the blocks deleted
   * files freed (src/disk-trim.ts). At most a minute; it never fails the stop.
   */
  /** The provider's step before a planned stop (boat.dev: trim the disk, src/disk-trim.ts); never fails the stop. */
  private async trimBeforeStop(sandboxId: string, signal?: AbortSignal, state?: string, timeoutMs?: number): Promise<void> {
    const hooks = this.sandboxProvider(sandboxId).machineHooks?.({
      warn: (line) => this.hooks.log.warn(line),
      debug: (line) => this.hooks.log.debug?.(line),
      ...(timeoutMs === undefined ? {} : { stopStepTimeoutMs: timeoutMs }),
    });
    await hooks?.beforeStop?.(sandboxId, { signal, ...(state === undefined ? {} : { state }) });
  }

  /**
   * Make sure a sandbox is up (resuming it within the slot limit). `wake.permit`:
   * the caller already took the wake slot and reports the outcome itself.
   * `wake.paidStart`: the user allowed a paid extra start for it.
   */
  bringUp(sandboxId: string, signal?: AbortSignal, wake?: { permit?: WakePermit; paidStart?: boolean }): Promise<Sandbox> {
    return this.ensureRunning(sandboxId, signal, wake?.permit, wake?.paidStart === true);
  }

  /**
   * Bring a sandbox up before sending it work: wait out stop/start
   * transitions, and resume a stopped one (one resume at a time, each
   * within the account's wake pacing).
   */
  private async ensureRunning(sandboxId: string, signal?: AbortSignal, given?: WakePermit, paidStart = false): Promise<Sandbox> {
    // A move to a new node stops it, maybe dropping what's written meanwhile: no work goes there now.
    if (await this.hooks.wakes?.moving?.(sandboxId)) {
      throw new TaskError(`Harbormaster is moving sandbox ${sandboxId} to a new boat.dev node: its node keeps failing its disk.`, "sandbox_moving", "Try again once it's back, in a few minutes (or see Needs you).");
    }
    const deadline = Date.now() + TRANSITION_WAIT_MS;
    const sandboxProvider = this.sandboxProvider(sandboxId);
    // The wake slot, taken once before the slot lock (a wait there would hold up creates).
    let permit: WakePermit | null = given ?? null;
    for (;;) {
      const sandbox = await sandboxProvider.findInfo(sandboxId, signal);
      if (sandbox === null) throw new TaskError(`Sandbox ${sandboxId} no longer exists.`, "sandbox_gone");
      this.observedSandboxStates.set(sandboxId, sandbox.state);
      if (ACTIVE_STATES.has(sandbox.state)) return sandbox;
      if (resumable(sandbox)) {
        // A slot the paid resume claimed for this sandbox is this wake's (it counts once).
        // Paced only where the provider's wakes are (boat.dev's): another provider's never take or hold one of boat's.
        if (permit === null && this.hooks.wakes !== undefined && sandboxProvider.caps.pacedWakes === true) permit = await this.hooks.wakes.pacer.acquire({ signal, ids: wakeIds({ sandboxId }) });
        const owned = given === undefined ? permit : null;
        const resumed = await this.withSlotLock(async () => {
          const current = await sandboxProvider.findInfo(sandboxId, signal);
          if (current === null) throw new TaskError(`Sandbox ${sandboxId} no longer exists.`, "sandbox_gone");
          if (ACTIVE_STATES.has(current.state)) return current;
          if (!resumable(current)) return null;
          const { limits } = await this.ensureSlot(signal, sandboxId, { paidStart });
          // A move to another size resumes onto it, whoever resumes (sizes).
          const type = this.sizes.pendingType(sandboxId);
          try {
            await sandboxProvider.resume(sandboxId, { ttlSeconds: ttlSeconds(await this.settings(), limits), type, signal });
          } catch (error) {
            if (type !== null) this.sizes.resumeFailed(sandboxId, error);
            if (signal?.aborted !== true) await owned?.failed();
            // A resize reports its own refusal and rolls back: the wake guard asks nothing for it.
            throw type === null ? error : markResize(error, type);
          }
          await owned?.succeeded();
          this.store.resetPreviewHealthForSandbox(sandboxId);
          return (await sandboxProvider.findInfo(sandboxId, signal)) ?? current;
        });
        if (resumed !== null) return resumed;
        continue;
      }
      if (TRANSITIONAL_STATES.has(sandbox.state) && Date.now() < deadline && signal?.aborted !== true) {
        await delay(3_000, signal);
        continue;
      }
      throw new TaskError(
        `Sandbox ${sandboxId} is ${sandbox.state}${sandbox.error ? ` (${sandbox.error})` : ""}.`,
        "sandbox_unavailable",
      );
    }
  }

  /**
   * Delete a sandbox the plugin created, unless another open task still uses
   * it. Sandboxes the user made (and lent to a task) are never deleted.
   */
  async releaseSandbox(sandboxId: string, exceptTaskId: string, signal?: AbortSignal): Promise<"deleted" | "kept" | "gone"> {
    if (this.store.macLeases.held(sandboxId).length) return "kept";
    // A failed ledger admission is not evidence that the physical rental ended.
    if (this.store.sandboxTasks(sandboxId).some(task=>task.sandboxSystem==="macos" && task.sandboxProvider!=="ownmac" && task.turns===0 && !task.threadId)) return "kept";
    if (!this.store.pluginOwnsSandbox(sandboxId) || this.claims.has(sandboxId)) return "kept";
    const others = this.store.liveSandboxTasks(sandboxId).filter((task) => task.id !== exceptTaskId);
    if (others.length > 0) return "kept";
    try {
      await this.sandboxProvider(sandboxId).delete(sandboxId, signal);
      return "deleted";
    } catch (error) {
      if (isNotFound(error)) return "gone";
      throw error;
    }
  }

  // -------------------------------------------------------------------------
  // Tasks

  /**
   * Create the task record and dispatch it in the background. Resolves with
   * the dispatched task when that takes less than `waitMs`; otherwise with
   * the task still `starting` (the dispatching thread is told if it later
   * fails). Failures inside the wait window reject, so callers see them.
   */
  async launchTask(input: StartTaskInput, waitMs: number): Promise<{ task: Task; pending: boolean }> {
    // The caller's signal (a CLI request, a tool call) ends when we return;
    // the background dispatch only stops on close or plugin unload.
    const { task, run } = await this.prepareTask({ ...input, signal: this.hooks.lifecycle });
    const done = run();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const outcome = await Promise.race([
      done.then(
        (dispatched) => ({ kind: "done" as const, task: dispatched }),
        (error: unknown) => ({ kind: "error" as const, error }),
      ),
      new Promise<{ kind: "timeout" }>((resolve) => {
        timer = setTimeout(() => resolve({ kind: "timeout" }), waitMs);
      }),
    ]);
    clearTimeout(timer);
    if (outcome.kind === "done") return { task: outcome.task, pending: false };
    if (outcome.kind === "error") {
      // The caller reports this failure itself; no [boat] message needed.
      this.store.update(task.id, { notifiedAt: new Date().toISOString() });
      throw outcome.error;
    }
    done.catch(() => this.deliverPending());
    return { task: this.store.get(task.id) ?? task, pending: true };
  }

  async startTask(input: StartTaskInput): Promise<Task> {
    const { run } = await this.prepareTask(input);
    return run();
  }

  /** The start queue installs this: every start outside it (a review, a test task, a rental restart) settles waiting requests for its work. */
  guardStarts(guard: StartGuard | null): void { this.startGuard = guard; }

  /** Automatic/public work cannot turn an explicit agent/model into paid approval. */
  async assertSubscriptionRoom(provider: Provider, options: { settings?: BoatSettings; signal?: AbortSignal; runner?: Runner; projectId?: string | null; repo?: string | null } = {}): Promise<boolean> {
    const settings = options.settings ?? await this.settings();
    if (!checksSubscription(settings)) return false;
    if (!this.hooks.quotas) {
      if (settings.relay.paidClaudeFallback) throw new TaskError("Current agent usage is unavailable. Automatic paid work will wait.", "agents_at_limit");
      return false;
    }
    const quotas = await this.hooks.quotas.read(options.signal, { fresh: true }).catch(() => new Map());
    options.signal?.throwIfAborted(); this.hooks.lifecycle.throwIfAborted();
    // With the paid fallback, the saved policy must still be the one this start was checked with.
    let current: BoatSettings | undefined;
    if (settings.relay.paidClaudeFallback) {
      current = await this.settings();
      options.signal?.throwIfAborted(); this.hooks.lifecycle.throwIfAborted();
    }
    // The decision itself is shared with the usage view's next step (relay.ts).
    const room = subscriptionRoom(provider, quotas, settings, { runner: options.runner, ...(current ? { current } : {}) });
    if (room === "unconfirmed") throw new TaskError(`${quotaStatus(quotas, provider)}. Current usage or the saved fallback policy could not be confirmed. This work will wait.`, "agents_at_limit");
    if (room === "wait") throw new TaskError(`${this.limitStatus(provider, quotas)}. This work will wait for the reset.`, "agents_at_limit");
    if (room === "paid" && governingProject(this.hooks.projects?.() ?? [], options.projectId ?? null, options.repo ?? null)?.neverPaidClaude) {
      throw new TaskError("This project does not permit automatic paid Claude. Wait for included allowance to reset.", "agents_at_limit");
    }
    return room === "paid";
  }

  private async prepareTask(input: StartTaskInput): Promise<{ task: Task; run: () => Promise<Task> }> {
    // Before any await: a waiting request for this work that starts while this one prepares refuses it at insertion.
    const sameWork = input.sameWork ?? (input.queuedStart ? undefined : this.startGuard?.({ threadId: input.orchestratorThreadId ?? null, since: input.requestedAt ?? new Date().toISOString() }));
    const settings = await this.settings();
    const title = input.title.trim();
    if (title === "") throw new TaskError("A task needs a title.", "invalid_task");
    if (input.brief.trim() === "") throw new TaskError("A task needs a brief.", "invalid_task");
    const parent = input.parentTaskId ? this.mustGet(input.parentTaskId) : null;
    const project = input.project ?? null;
    // GitHub is the source of truth: with a project, a worker always gets a repo.
    const repo = input.repo ? normalizeRepo(input.repo) : (parent?.repo ?? project?.repos[0]?.repo ?? null);
    const projectEntry = repo === null ? null : (project?.repos.find((entry) => entry.repo.toLowerCase() === repo.toLowerCase()) ?? null);
    const baseBranch =
      (input.baseBranch?.trim() ? assertBranch(input.baseBranch.trim(), "base branch") : null) ??
      parent?.baseBranch ??
      projectEntry?.baseBranch ??
      null;
    const extraRepos: ProjectRepo[] = parent
      ? parent.extraRepos
      : project !== null && projectEntry !== null
        ? project.repos.filter((entry) => entry !== projectEntry)
        : [];
    const environment = input.environment?.trim() || parent?.environment || project?.environment || null;
    // "none": a fresh sandbox even when the project names a snapshot. A repo
    // outside the project doesn't start from the project's snapshot.
    const snapshot =
      input.snapshot?.trim() === "none" ? null : input.snapshot?.trim() || parent?.snapshot || (projectEntry !== null ? (project?.snapshot ?? null) : null);
    const boatProject = project?.id ?? parent?.boatProject ?? null;
    // Where its sandbox runs: a named sandbox's provider, its parent's, else its project's (Runs on).
    const sandboxProvider = this.providerForNewTask(input, parent, boatProject, repo);
    const storedProject = governingProject(this.hooks.projects?.() ?? [], boatProject, repo);
    const scopedClaude = input.queuedStart?.claudePaidContinuation === true;
    if (scopedClaude && (!input.queuedStart?.paidApproved || input.role === "review" || parent !== null || input.provider !== "claude" || storedProject?.neverPaidClaude)) {
      throw new TaskError("Claude continuation needs explicit confirmation for this task and a project that permits it.", "claude_continuation_unavailable");
    }
    const sandboxSystem = parent !== null ? parent.sandboxSystem ?? "linux" : input.sandboxSystem ?? storedProject?.sandboxSystem ?? sandboxProvider.caps.os;
    if (sandboxSystem === "macos" && !canHostMac(sandboxProvider)) throw new TaskError(`${sandboxProvider.displayName} cannot host Mac tasks. Choose a Mac provider in Runs on.`, "provider_unavailable");
    const protect = protectedBranches(
      project,
      [baseBranch, ...extraRepos.map((entry) => entry.baseBranch), ...this.projectBaseBranches([repo, ...extraRepos.map((entry) => entry.repo)])],
      alwaysProtectedBranches(settings.extraProtectedBranches),
    );
    const roleProvider = input.role === "review" ? settings.reviewProvider : settings.implementProvider;
    // A model, or an effort level only one agent has, names that agent: it
    // wins over a default pick and is never switched for room.
    const askedModel = input.model?.trim() || null;
    const askedEffort = input.reasoningEffort?.trim() || null;
    const choiceAgent = modelAgent(askedModel) ?? effortAgent(askedEffort);
    const flexible = input.provider == null || input.flexibleAgent === true;
    const designClaudePreference = input.role !== "review" && input.purpose === "design" && settings.preferClaudeForDesign === true && input.provider !== "codex" && choiceAgent !== "codex";
    const namesAgent = designClaudePreference || !flexible || askedModel !== null || effortAgent(askedEffort) !== null;
    let provider = designClaudePreference ? "claude" as Provider : (flexible ? choiceAgent : null) ?? input.provider ?? roleProvider;
    // With one agent (Coding agents), everything runs on it; a setting or
    // request for the other one falls back with a note instead of failing.
    const only = onlyAgent(settings.agents);
    let agentNote: string | null = null;
    if (designClaudePreference && (only === "codex" || settings.notConnectedAgents.includes("claude"))) throw new TaskError("Design work prefers Claude, but Claude is unavailable. Connect Claude or explicitly choose another agent.", "agents_at_limit");
    if (only !== null && provider !== only) {
      agentNote = `Only ${AGENT_NAME[only]} is set up (Coding agents), so ${AGENT_NAME[only]} runs this ${input.role === "review" ? "review" : "task"} instead of ${AGENT_NAME[provider]}`;
      provider = only;
    }
    const relay = effectiveRelay(settings.relay, settings.agents);
    // A review of existing work goes to the agent with room, like a follow-up
    // (both agents, switching on limits on, the agent not named by hand).
    const reviewWithRoom =
      input.role === "review" &&
      parent !== null &&
      !namesAgent &&
      settings.autoFailover &&
      only === null &&
      !settings.notConnectedAgents.includes(otherAgent(provider));
    // A default agent near its usage limit gives way to the other one; with
    // both near their limits, wait rather than pay for extra usage.
    let relayNote: string | null = null;
    if ((!namesAgent || agentNote !== null) && this.hooks.quotas && (relay.enabled || reviewWithRoom || settings.avoidExtraUsage)) {
      const quotas = await this.hooks.quotas.read().catch(() => new Map());
      // With the relay off, the default agent stays; only "both out" still stops new work.
      const pick = startAgent(provider, quotas, relay, settings.agents, relay.enabled || reviewWithRoom);
      if (pick === null && settings.avoidExtraUsage) {
        throw only !== null
          ? new TaskError(
              `${this.limitStatus(only, quotas)}.`,
              "agents_at_limit",
              `Wait for a reset (\`bb boat relay status\` shows when), or name the agent explicitly (agent ${only}) to use paid extra usage.`,
            )
          : new TaskError(
              `${this.limitStatus("claude", quotas)}; ${this.limitStatus("codex", quotas)}.`,
              "agents_at_limit",
              "Wait for a reset (`bb boat relay status` shows when), or name an agent explicitly to use paid extra usage.",
            );
      }
      if (pick !== null && pick !== provider) {
        const used = quotas.get(provider)?.usedPercent;
        relayNote =
          input.role === "review" && used !== undefined
            ? `${this.limitStatus(provider, quotas)}; ${AGENT_NAME[pick]} runs this review`
            : `${this.limitStatus(provider, quotas)}, so ${AGENT_NAME[pick]} runs this task`;
        provider = pick;
      }
    }
    const roleModel = (input.role === "review" ? settings.reviewModel : settings.implementModel).trim() || null;
    const configuredModel = provider === roleProvider ? roleModel : defaultModelFor(provider, settings);
    // A model for the agent the user doesn't have can't run on the other one:
    // its id says so, or the request named that agent for it.
    const namedAgent = input.flexibleAgent ? null : (input.provider ?? null);
    const explicitModel = only !== null && askedModel !== null && (modelAgent(askedModel) ?? namedAgent ?? only) !== only ? null : askedModel;
    // A tier picks model and effort. Without one, a model from the settings is
    // used as before; otherwise the role's default tier (Build, or Review).
    const tier: Tier | null = input.tier ?? (explicitModel || configuredModel ? null : defaultTierFor(input.role));
    const choice = tier === null ? null : choiceFor(settings.modelTiers, tier, provider);
    // A project's own repo is trusted as the project says; anything else is ad hoc.
    // Trust follows the repo: any of your projects that has it decides.
    // Trust follows the repo across all your projects (the current settings, not
    // an orchestrator's old copy); a project's own setting is the fallback.
    const repoMode = (entry: string): Runner | null =>
      this.hooks.repoWorkerMode?.(entry) ?? (project !== null && project.repos.some((each) => each.repo.toLowerCase() === entry.toLowerCase()) ? project.workerMode : null);
    const projectMode = repo === null ? null : repoMode(repo);
    const repos = [repo, ...extraRepos.map((entry) => entry.repo)].filter((entry): entry is string => entry !== null);
    // One rule for every repo the task clones: the runner's, --chat's and New task's.
    const trust = chatTrust(repos, settings, repoMode);
    const runner = this.chooseRunner(input, parent, settings, trust);
    if (input.subscriptionGuard) await input.subscriptionGuard.check(provider, settings, runner);
    if (input.nativeReview) await this.assertSubscriptionRoom(provider, { settings, signal: input.nativeReview.signal, runner });
    // A sandbox that runs bb (or did) holds this bb's login: never for repos you
    // don't trust, whatever the runner. Its own task's sandbox is no news to a review.
    const named = namedSandbox(input.sandbox);
    if (named !== null && !trust.trusted && !(parent !== null && named === parent.sandboxId && repo === parent.repo) && (await this.sandboxHasBb(named))) {
      throw new TaskError(
        `Sandbox ${named} runs bb (a task chat's or orchestrator's machine, or bb was installed there for a move), so a repo you don't trust can't run there, headless or not.`,
        "untrusted_sandbox",
        "Use a new sandbox, or add the repo to a project with Run tasks as chats on if you trust it.",
      );
    }
    // What the rules alone would have picked (null: they'd refuse), for the history.
    const ruleRunner = input.runner == null ? runner : this.tryRules(input, parent, settings, trust);
    // A worker chat runs bb in its sandbox, which reaches this bb through bb Connect.
    const connectState = (runner === "chat" || ruleRunner === "chat") && this.hooks.connect ? await this.hooks.connect() : null;
    if (runner === "chat" && connectState !== null) {
      const connect = connectState;
      if (connect.state === "off") {
        throw new TaskError(
          "Task chats need bb Connect, and it isn't set up on this bb.",
          "connect_required",
          input.runner === "chat"
            ? `${connect.fix ?? CONNECT_FIX} Or start it headless (--headless, or Run as a chat off in New task).`
            : `${connect.fix ? `${connect.fix} ` : ""}Or run tasks in boat: \`bb boat config set workers boat\` (Settings → Plugins → Harbormaster → How tasks run).`,
        );
      }
    }
    // Signed in, a plan that can start a sandbox, and this agent's login, before
    // anything is created (a sandbox the setup can't use would cost a start).
    // A review that reuses its task's sandbox needs no start; when it may
    // still get a new one, createSandbox checks the plan right before.
    if (this.hooks.preflight && sandboxSystem !== "macos" && sandboxProvider.id !== "instabox") {
      await this.hooks.preflight({ agent: provider, runner, environment, newSandbox: surelyNewSandbox(input, parent, settings), ...(sandboxProvider.id === DEFAULT_PROVIDER_ID ? {} : { provider: sandboxProvider.id }) });
    }
    // Headless because the rules don't trust the repo (asked for or not): the Untrusted repo badge.
    const ruled = runner === "boat" && ruleRunner === "boat" && this.hooks.chat !== undefined && settings.workerMode === "chat";
    const untrusted = ruled && repo !== null && projectMode === null && (parent === null || this.store.latestEvent(parent.id, "trust") !== null);
    // Headless for another repo the task clones (its own is trusted).
    const otherUntrusted = ruled && parent === null && !trust.trusted && (repo === null || (projectMode ?? settings.adhocWorkerMode) === "chat");
    const model = agentModel(runner, provider, explicitModel ?? choice?.model ?? configuredModel);
    // Likewise an effort level only the missing agent has (ultra, ultracode).
    const explicitEffort = agentNote !== null && (effortAgent(askedEffort) ?? provider) !== provider ? null : askedEffort;
    const reasoningEffort = agentEffort(runner, provider, explicitEffort || choice?.effort || settings.reasoningEffort.trim() || null);
    assertFrontierAllowed(settings.modelTiers, tier, model, reasoningEffort, input.userApproved === true);
    const reason = input.reason?.trim() ? clip(input.reason.trim().replace(/\s+/g, " "), 300) : null;
    // The new sandbox's size: asked for, the project's, or the setting (sizes).
    const sandboxChoice = (input.sandbox ?? "").trim();
    const sizing = await this.sizes.resolveNewType({
      requested: input.machineType ?? null,
      checkPlan: sandboxSystem !== "macos" && (sandboxChoice === "" || sandboxChoice === "new" || sandboxChoice === "auto"),
      projectId: boatProject,
      repo,
      parent,
      role: input.role,
      settings,
      userApproved: input.userApproved === true,
      // A new sandbox goes on the task's provider: its plan's sizes apply.
      provider: sandboxProvider,
    });
    if (input.nativeReview) {
      input.nativeReview.signal?.throwIfAborted();
      this.assertNativeReviewSource(input.nativeReview.source);
      if (input.role !== "review" || input.parentTaskId !== input.nativeReview.source.taskId || input.repo !== input.nativeReview.source.repo || input.pr !== input.nativeReview.source.prUrl || provider !== input.nativeReview.source.reviewer || input.sandbox !== "new") {
        throw new TaskError("The selected native reviewer requires a separate review sandbox and its selected agent.", "review_source_changed");
      }
    }
    const id = input.queuedStart?.taskId ?? newTaskId();
    const now = new Date().toISOString();

    let branch: string | null = null;
    let checkout: CheckoutMode | null = null;
    if (repo !== null) {
      if (input.pr) {
        checkout = { kind: "pull-request", pr: input.pr };
      } else if (input.role === "implement" || input.role === "custom") {
        // Anything that may change code works on its own branch.
        branch = assertBranch(input.branch?.trim() || `boat/${id.slice(2)}-${slug(title)}`);
        if (protect.includes(branch)) {
          throw new TaskError(
            `"${branch}" is a base branch; tasks never push to it.`,
            "invalid_branch",
            "Give the task its own branch (or omit --branch for boat/<id>-<title>); it opens a draft PR against the base.",
          );
        }
        checkout = { kind: "new-branch", branch, base: baseBranch };
      } else if (input.branch) {
        branch = assertBranch(input.branch);
        checkout = { kind: "existing-branch", branch };
      } else if (parent?.branch) {
        branch = parent.branch;
        checkout = { kind: "existing-branch", branch };
      } else {
        checkout = { kind: "default-branch", base: baseBranch };
      }
    }

    // How the work lands. A review follows its implementer. Otherwise the current
    // project settings for the repo decide (the stricter "push" wins), but only
    // for a new branch off the project's base: a checked-out PR or existing
    // branch, or another base, goes through pull requests.
    const fromProject = project !== null && projectEntry !== null && baseBranch === projectEntry.baseBranch ? project.delivery : null;
    const projectDelivery = repo === null || baseBranch === null ? null : (this.hooks.repoDelivery?.(repo, baseBranch) ?? fromProject);
    const delivery: "pr" | "push" =
      parent !== null
        ? parent.delivery
        : projectDelivery === "push" && checkout !== null && (checkout.kind === "new-branch" || checkout.kind === "default-branch")
          ? "push"
          : "pr";
    const record: Task = {
      id,
      title: clip(title, 200),
      compactTitle: input.compactTitle?.trim().slice(0, 120) || null,
      claudePaidContinuation: scopedClaude && provider === "claude",
      claudePaidContinuationRevoked: false,
      purpose: input.purpose ?? null,
      designClaudePreference,
      role: input.role,
      status: "starting",
      orchestratorThreadId: input.orchestratorThreadId ?? null,
      projectId: input.projectId ?? null,
      repo,
      repoPath: null,
      branch,
      baseBranch,
      sandboxId: null,
      conversationId: null,
      promptId: null,
      provider,
      model,
      reasoningEffort,
      tier,
      reason,
      runner,
      threadId: null,
      hostId: null,
      environmentId: null,
      readyAt: null,
      readyNote: null,
      delivery,
      boatProject,
      environment,
      snapshot,
      extraRepos,
      ...(sandboxProvider.id === DEFAULT_PROVIDER_ID ? {} : { sandboxProvider: sandboxProvider.id }),
      ...(sandboxSystem === "macos" ? { sandboxSystem } : {}),
      brief: input.brief.trim(),
      parentTaskId: parent?.id ?? null,
      prUrl: input.pr && /^https:\/\//.test(input.pr) ? input.pr : (parent?.prUrl ?? null),
      result: null,
      error: null,
      turns: 0,
      ownsSandbox: true,
      createdAt: now,
      updatedAt: now,
      finishedAt: null,
      notifiedAt: null,
      unshipped: null,
      shipApproval: null,
      startOptions: {machineType:sizing.type,confirmUntrustedChat:input.confirmUntrustedChat ?? null},
    };
    if (input.subscriptionGuard) await input.subscriptionGuard.check(provider, settings, runner);
    const paidFallback = (settings.relay.paidClaudeFallback === true || designClaudePreference) && !input.queuedStart?.paidApproved && await this.assertSubscriptionRoom(provider, { settings: designClaudePreference ? { ...settings, avoidExtraUsage: true } : settings, signal: input.signal, runner, projectId: boatProject, repo });
    if (input.nativeReview) {
      await this.assertSubscriptionRoom(provider, { settings, signal: input.nativeReview.signal, runner });
      this.assertNativeReviewSource(input.nativeReview.source);
    }
    if (input.queuedStart) await input.queuedStart.beforeInsert();
    input.subscriptionGuard?.assertCurrent();
    input.signal?.throwIfAborted();
    input.macRentalStart?.assertCurrent();
    const task = input.queuedStart ? input.queuedStart.insert(record, () => this.store.insert(record), settings) : sameWork ? sameWork.insert(record, () => this.store.insert(record)) : this.store.insert(record);
    input.macRentalStart?.inserted(task.id);
    if(input.macRentalSelected && input.macRentalApproval)ownMacEvent(this.store,task.id,"ownmac-rental-selection",{provider:input.macRentalApproval.provider,model:input.macRentalApproval.model},"The owner selected this rental route for this task only. Nothing was rented.");
    if (paidFallback) this.store.addEvent(task.id, "paid-fallback-authorized", "Automatic Claude extra usage authorized by the saved fallback policy after included allowances reached the cutoff. Claude's billing controls apply; no euro balance is available to Harbormaster.");
    if (input.nativeReview) this.store.addEvent(id, "native-review-source", JSON.stringify(input.nativeReview.source));
    if (!input.macRecovery) this.store.addEvent(id, "created", `${input.role} task created · ${modelLine(tier, model, reasoningEffort, reason)}`);
    if (input.measureMemory) this.sizes.watch(id); // sizes
    if (agentNote !== null) this.store.addEvent(id, "agent", agentNote);
    if (relayNote !== null) this.store.addEvent(id, "relay", relayNote);
    if (untrusted) {
      this.store.addEvent(id, "trust", `${repo} isn't one of your projects: the task runs headless in boat, with no access to your bb.`);
    }
    if (otherUntrusted) {
      this.store.addEvent(id, "runner", `Runs headless in boat: ${lowerFirst(trustText(trust))}, and the task clones ${trust.untrustedRepos.length === 1 ? "it" : "them"} too`);
    }
    if (input.runner != null && ruleRunner !== null && ruleRunner !== runner && input.evidence !== false) {
      this.store.addEvent(
        id,
        "runner",
        runner === "chat"
          ? "Runs as a task chat, as asked (How tasks run would run it headless)"
          : connectState?.state === "off"
            ? "Runs headless in boat: task chats need bb Connect, which is off"
            : "Runs headless in boat, as asked (How tasks run would make it a task chat)",
      );
    }
    if (input.runner == null && runner === "boat" && parent?.runner === "chat" && this.userMadeChat(parent)) {
      this.store.addEvent(id, "runner", `Runs headless: task ${parent.id} is a task chat only because the user asked, so its reviews don't get this bb's reach`);
    }
    if (runner === "chat" && input.runner === "chat") {
      if (!trust.trusted) this.store.addEvent(id, "trust-confirmed", `${trustText(trust)}; started as a task chat after the warning in New task (its sandbox can reach this bb).`);
    }
    if (!input.macRecovery && input.userApproved === true && needsFrontierApproval(settings.modelTiers, tier, model, reasoningEffort)) {
      this.store.addEvent(id, "approval", "Frontier at max effort, approved by the user");
    }
    // The implementer's history shows its reviews, so nobody starts a second one by mistake.
    if (input.role === "review" && parent !== null) {
      this.store.addEvent(parent.id, "review", `Review ${id} started (${provider} · ${modelLine(tier, model, reasoningEffort, null)})`);
    }
    this.hooks.changed([id]);

    // Registered now, so closing the task before run() starts still cancels it.
    const controller = new AbortController();
    this.dispatches.set(id, controller);
    // The project's own instructions for its tasks (a project given, else the parent's or the repo's).
    const projectNotes =
      project !== null ? (project.instructions?.trim() ? [project.instructions.trim()] : []) : (this.hooks.projectInstructions?.(boatProject, repo) ?? []);
    const run = () => this.runTask(task, input, controller, { parent, repo, checkout, provider, model, settings, protect, projectNotes, sizing });
    return { task, run };
  }

  /** The rules' trust for these repos (the plugin's projects and How tasks run), for a task that exists. */
  chatTrust(repos: readonly string[], settings: Pick<BoatSettings, "workerMode" | "adhocWorkerMode">): ChatTrust {
    return chatTrust(repos, settings, (repo) => this.hooks.repoWorkerMode?.(repo) ?? null);
  }

  /** This bb can run task chats at all (the chat runner is there). */
  canRunChats(): boolean {
    return this.hooks.chat !== undefined;
  }

  /** bb runs on this sandbox, or did (a task chat's or orchestrator's machine, a move's install): it may hold bb's login. */
  private async sandboxHasBb(sandboxId: string): Promise<boolean> {
    if (this.store.machineForSandbox(sandboxId) !== null || this.store.sandboxHadBb(sandboxId)) return true;
    return this.hooks.chat !== undefined && (await this.hooks.chat.findMachine(sandboxId).catch(() => null)) !== null;
  }

  /** A task chat the user made against the rules (a confirmed start or move): its reviews don't follow it. */
  private userMadeChat(task: Task): boolean {
    return this.store.latestEvent(task.id, "trust-confirmed") !== null;
  }

  private tryRules(input: StartTaskInput, parent: Task | null, settings: BoatSettings, trust: ChatTrust): Runner | null {
    try {
      return this.chooseRunner({ ...input, runner: null }, parent, settings, trust);
    } catch {
      return null;
    }
  }

  /**
   * An explicit "chat": this bb runs task chats, a named sandbox already runs
   * bb, and the rules trust the repos or the user confirmed the warning.
   */
  private explicitChat(input: StartTaskInput, trust: ChatTrust): Runner {
    if (this.hooks.chat === undefined) throw new TaskError("This bb can't run task chats.", "chat_unavailable", "Start it headless instead (drop --chat).");
    const named = namedSandbox(input.sandbox);
    if (named !== null && this.store.hostForSandbox(named) === null && !input.macRecovery) {
      throw new TaskError(`Sandbox ${named} doesn't run bb, so a task chat can't start there.`, "sandbox_not_chat", "Use a new sandbox, or start it headless.");
    }
    if (!confirmCovers(input.confirmUntrustedChat, trust)) throw this.untrustedRepoError(trust, "start", input.confirmUntrustedChat != null);
    return "chat";
  }

  /** A task chat the rules don't allow and the user didn't confirm (or confirmed for other repos). */
  private untrustedRepoError(trust: ChatTrust, via: "start" | "move", confirmedOther: boolean, ownRepos?: readonly string[]): TaskError {
    const repo = trust.untrustedRepos[0] ?? null;
    const what = via === "start" ? "start as a task chat" : "continue as a task chat";
    // A move: a repo another task ran in the same sandbox counts too.
    const other = repo !== null && ownRepos !== undefined && !ownRepos.some((own) => own.toLowerCase() === repo.toLowerCase());
    const message = confirmedOther
      ? `The task's repos changed after the warning: your projects don't run tasks on ${trust.untrustedRepos.join(", ")} as chats.`
      : trust.workersBoat
        ? `How tasks run is set to In boat, so ${repo === null ? "a task" : other ? `a task whose sandbox also ran ${repo}` : repo} can't ${what} here.`
        : other
          ? `Another task ran ${repo} in this task's sandbox, and your projects don't run tasks on it as chats, so this task can't ${what} there.`
          : this.hooks.repoWorkerMode?.(repo ?? "") === "boat"
            ? `${repo}'s project runs its tasks headless (Run tasks as chats is off), so it can't ${what} here.`
            : `${repo} isn't in one of your projects with Run tasks as chats on, so it can't ${what} here.`;
    const hint = confirmedOther
      ? "Check the warning again, then try again."
      : via === "start"
        ? "A task chat's sandbox can reach this bb, so the user decides: Run as a chat in New task on the Cloud agents page asks them, or they add the repo to a project with Run tasks as chats on (Settings → Plugins → Harbormaster → Projects). Or run it headless: drop --chat."
        : "A task chat's sandbox can reach this bb, so the user decides: Continue as a chat on the task's page asks them, or they add the repo to a project with Run tasks as chats on (Settings → Plugins → Harbormaster → Projects).";
    return new TaskError(message, "untrusted_repo", hint);
  }

  /** Workers are bb chats unless the setting, a boat sandbox or the implementer says otherwise. */
  private chooseRunner(input: StartTaskInput, parent: Task | null, settings: BoatSettings, trust: ChatTrust): Runner {
    if (input.runner === "boat") return "boat";
    if (input.runner === "chat") return this.explicitChat(input, trust);
    if (this.hooks.chat === undefined || settings.workerMode !== "chat") return "boat";
    // A task the user made a chat against the rules: its reviews run headless,
    // so no more sandboxes get this bb's reach without their say.
    if (parent !== null && parent.runner === "chat" && this.userMadeChat(parent)) return "boat";
    // Worker chats hold bb machine credentials: only for repos you trust. A
    // review follows its implementer; a task without a repo clones no code.
    const trusted: Runner = parent !== null ? parent.runner : trust.trusted ? "chat" : "boat";
    const choice = namedSandbox(input.sandbox);
    if (choice !== null) {
      // A named sandbox without a bb machine stays a boat conversation.
      if (this.store.hostForSandbox(choice) === null) return "boat";
      // One with a machine holds bb credentials: never for a repo you don't trust.
      if (trusted === "boat") {
        throw new TaskError(
          `Sandbox ${choice} runs bb (a task chat's machine); a repo you don't trust can't run there.`,
          "untrusted_sandbox",
          "Use a new sandbox, or add the repo to a project if you trust it.",
        );
      }
      return "chat";
    }
    return trusted;
  }

  /** Every base branch your projects use for these repos: workers never push to one. */
  projectBaseBranches(repos: readonly (string | null)[]): string[] {
    return repos.flatMap((repo) => (repo === null ? [] : (this.hooks.repoBaseBranches?.(repo) ?? [])));
  }

  /** Keep a turn's evidence links: later turns' messages replace the result. */
  private recordEvidence(taskId: string, text: string): void {
    const links = evidenceLinks(text);
    if (links.length > 0) this.store.addEvent(taskId, "evidence-links", JSON.stringify(links));
  }

  /** Every evidence link the task's turns uploaded, oldest first. */
  evidenceLinks(taskId: string): string[] {
    const links: string[] = [];
    for (const event of this.store.events(taskId, 1000)) {
      if (event.kind !== "evidence-links") continue;
      try {
        for (const link of JSON.parse(event.text) as unknown[]) if (typeof link === "string" && !links.includes(link)) links.push(link);
      } catch {
        // Not ours.
      }
    }
    return links;
  }

  /** Check a repo out in a sandbox with the push guard, on the sandbox's provider (src/sandbox-repos.ts). */
  prepareRepo(sandboxId: string, repo: string, checkout: CheckoutMode, options: PrepareOptions = {}): Promise<PreparedRepo> {
    return this.repos.prepareRepo(this.sandboxProvider(sandboxId), sandboxId, repo, checkout, options);
  }

  /**
   * Check out a repo, recording what boat's GitHub login may do there and
   * when it expires; no access or an expired login fails with what to fix.
   */
  private async prepareChecked(
    taskId: string,
    sandboxId: string,
    repo: string,
    checkout: CheckoutMode,
    options: PrepareOptions,
  ): Promise<PreparedRepo> {
    try {
      const prepared = await this.prepareRepo(sandboxId, repo, checkout, options);
      if (prepared.canPush !== undefined && prepared.canPush !== null) {
        this.store.setRepoAccess(repo, prepared.canPush ? "write" : "read", null);
        this.store.addEvent(taskId, "access", `GitHub access to ${repo}: ${prepared.canPush ? "can push" : "read only"}`);
      }
      if (prepared.githubExpiresAt) this.store.addEvent(taskId, "github-token", prepared.githubExpiresAt);
      return prepared;
    } catch (error) {
      if (error instanceof ProviderError && (error.code === "repo_access" || error.code === "github_token_expired")) {
        this.store.setRepoAccess(repo, error.code === "repo_access" ? "none" : "expired", error.message);
        throw new TaskError(error.message, error.code);
      }
      throw error;
    }
  }

  /** When the task's sandbox's GitHub token expires (ISO), as last seen (a review sharing the implementer's sandbox uses its). */
  private githubExpiry(task: Task): string | null {
    const own = this.store.latestEvent(task.id, "github-token");
    if (own !== null) return own.text;
    const parent = task.parentTaskId ? this.store.get(task.parentTaskId) : null;
    return parent !== null && parent.sandboxId === task.sandboxId ? (this.store.latestEvent(parent.id, "github-token")?.text ?? null) : null;
  }

  /**
   * Before work that needs GitHub (a push, a PR, a ship): an expired sandbox
   * token is caught here, with what to do, instead of failing mid-turn. A
   * ship asks the sandbox every time (its push is next), and where a stop and
   * resume gives a sandbox a fresh login (boat.dev), it renews one that ran
   * out or would run out before its checks and hold end (renewGithubLogin).
   * Nothing here touches the checkouts: the approved commits stay as they are.
   */
  private async assertGithubLogin(task: Task, options: { signal?: AbortSignal; resume?: boolean; forShip?: boolean } = {}): Promise<void> {
    let recorded = this.githubExpiry(task);
    const provider = this.sandboxProvider(task);
    if (task.sandboxId !== null && provider.refreshGithubLogin) {
      const expiry = await provider.refreshGithubLogin(task.sandboxId, options.signal);
      if (expiry) { if (expiry !== recorded) this.store.addEvent(task.id, "github-token", expiry); recorded = expiry; }
    }
    if (task.sandboxId === null) return;
    // A turn can run a while: a token running out within it is checked too.
    if (!options.forShip && (recorded === null || Date.parse(recorded) - Date.now() > GITHUB_LOGIN_MARGIN_MS)) return;
    // Ask the sandbox (boat may have given it a fresh login). A stopped one is
    // woken first when the work is about to run there anyway.
    const sandbox = await this.sandboxProvider(task).findInfo(task.sandboxId, options.signal).catch(() => null);
    if (sandbox === null) return;
    if (!ACTIVE_STATES.has(sandbox.state)) {
      if (!options.resume) return;
      await this.resumeSandbox(task.sandboxId, options.signal);
    }
    let login = await this.readGithubLogin(task, options.signal);
    let expiresAt = login.expiresAt ?? recorded;
    // Why a ship's renewal didn't happen or didn't work (null: none was needed); stopped: the sandbox stayed stopped.
    let renewal: { why: string; stopped: boolean } | null = null;
    if (options.forShip && provider.caps.githubLoginOnResume === true && loginLeft(login, expiresAt) < GITHUB_LOGIN_MARGIN_MS) {
      renewal = await this.renewGithubLogin(task, options.signal);
      if (renewal === null) {
        login = await this.readGithubLogin(task, options.signal);
        expiresAt = login.expiresAt;
        if (loginLeft(login, expiresAt) >= 10 * 60_000) {
          this.store.addEvent(task.id, "sandbox", `Renewed the sandbox's GitHub login with a stop and resume of sandbox ${task.sandboxId}${expiresAt ? ` (it runs out at ${utcClock(expiresAt)} UTC)` : ""}`);
          return;
        }
        renewal = { why: "the sandbox still had the old login after the resume", stopped: false };
      }
    }
    if (!renewal?.stopped && loginLeft(login, expiresAt) >= 10 * 60_000) return;
    throw this.expiredGithubLogin(task, expiresAt, { forShip: options.forShip === true, renewal });
  }

  /**
   * An expired sandbox GitHub login, with exactly what fixes it: the
   * sandbox named, and the commands. `renewal`: why a ship's renewal didn't
   * happen or didn't work; `refused`: GitHub refused the ship's fetch or push.
   */
  private expiredGithubLogin(task: Task, expiresAt: string | null, how: { forShip: boolean; renewal?: { why: string; stopped: boolean } | null; refused?: "fetch" | "push" }): TaskError {
    const provider = this.sandboxProvider(task);
    const id = task.sandboxId!;
    const remedy = provider.caps.githubLoginOnResume === true
      ? `Stop and resume sandbox ${id} (\`bb boat sandbox stop ${id}\`, then \`bb boat sandbox wake ${id}\`) to give it a fresh login`
      : "Refresh this machine’s GitHub credential source in bb settings";
    const ended = expiresAt !== null && Number.isFinite(Date.parse(expiresAt)) ? `this one ${Date.parse(expiresAt) <= Date.now() ? "ran out" : "runs out"} at ${utcClock(expiresAt)} UTC` : null;
    const about = [provider.id === "boat" ? "boat's GitHub tokens last about 8 hours" : null, ended].filter((part) => part !== null).join("; ");
    const expired = `Task ${task.id}'s sandbox ${id} has an expired GitHub login${about ? ` (${about})` : ""}`;
    const keep = "Don't close this task or delete its sandbox: the approved commits exist only there.";
    if (how.renewal?.stopped) {
      return new TaskError(
        `${expired}, so it can't push the approved work. Harbormaster stopped the sandbox to renew the login, but couldn't start it again: ${how.renewal.why}.`,
        "github_token_expired",
        `Start it with \`bb boat sandbox wake ${id}\` (that gives it a fresh login), then ship again. ${keep}`,
      );
    }
    if (!how.forShip) {
      return new TaskError(
        `${expired}, so the agent can't push or open pull requests from it.`,
        "github_token_expired",
        `${remedy} and try again; if that doesn't help, start the work again in a new sandbox (boat_dispatch with context_from ${task.id}).`,
      );
    }
    const why = how.refused ? `, so GitHub refused the ship's ${how.refused} and nothing was pushed` : ", so it can't push the approved work";
    const renewal = how.renewal ? ` Harbormaster didn't renew it with a stop and resume of the sandbox: ${how.renewal.why}.` : "";
    return new TaskError(`${expired}${why}.${renewal}`, "github_token_expired", `${remedy}, then ship again. ${keep}`);
  }

  /** The sandbox's GitHub login now, its expiry recorded (never the token: only whether GitHub accepts it, and until when). */
  private async readGithubLogin(task: Task, signal?: AbortSignal): Promise<{ valid: boolean | null; expiresAt: string | null }> {
    const login = await this.repos.githubLogin(this.sandboxProvider(task), task.sandboxId!, signal).catch(() => ({ valid: null, expiresAt: null }));
    if (login.expiresAt) this.store.addEvent(task.id, "github-token", login.expiresAt);
    return login;
  }

  /**
   * Renew a sandbox's GitHub login the way a stop and resume does: boat.dev
   * puts a fresh login into a sandbox only when it pushes the sandbox's
   * environment config, at a start or a resume. (`boat env upgrade` re-pins
   * only sandboxes behind their environment's latest version, so one already
   * on it isn't touched: "0 sandboxes upgraded".) For a ship, which holds
   * the sandbox's claim: once, and only when nothing else could be cut off
   * and the resume can use an included boat start. A stop keeps the disk, so
   * the checkouts and their commits come back exactly as they were; nothing
   * runs in them. Null when it's back up; otherwise why not (`stopped`: it
   * stopped the sandbox and couldn't start it again).
   */
  private async renewGithubLogin(task: Task, signal?: AbortSignal): Promise<{ why: string; stopped: boolean } | null> {
    const sandboxId = task.sandboxId!;
    const provider = this.sandboxProvider(task);
    const refused = (why: string) => ({ why, stopped: false });
    // A task chat's machine stops only through bb, whose stop trims the disk after any check made here:
    // nothing could make sure a build that starts meanwhile isn't cut off.
    if (this.hooks.chat !== undefined && this.store.hostForSandbox(sandboxId) !== null) {
      return refused("it runs a task chat, and bb stops those with its own steps after Harbormaster's last check, so Harbormaster can't make sure nothing would be cut off");
    }
    const early = this.workingForRenewal(task);
    if (early !== null) return refused(early);
    try {
      // The trim first (up to a minute): the checks that decide the stop come after it.
      await this.trimBeforeStop(sandboxId, signal);
      // Last before the stop, read now and together: boat's start limits (the resume is a boat start:
      // only an included one, never a paid extra start), a move, and what runs in the sandbox.
      const [{ limits }, moving, sample] = await Promise.all([
        this.capacity(signal, sandboxId).catch(() => ({ limits: null })),
        this.hooks.wakes?.moving?.(sandboxId).catch(() => true) ?? false,
        provider.processes(sandboxId, signal).catch(() => null),
      ]);
      // Nothing awaited from here to the stop.
      const start = startCheck(limits, false);
      if (!start.ok) {
        return refused(
          start.code === "start_blocked" ? "boat won't start a sandbox right now"
            : start.code === "no_start" ? "no included boat start is left for the resume"
            : "the resume could be a paid extra start, and Harbormaster never starts one on its own",
        );
      }
      if (moving) return refused("it's being moved");
      // A reading that fails or isn't live (a stored sample) counts as busy (processesBusy's cached reading isn't used).
      if (sample === null || sample.live !== true) return refused("Harbormaster couldn't read what runs in it, so it can't tell that nothing would be cut off");
      if (busyProcesses(sample).length > 0) return refused("processes are still working in it");
      const late = this.workingForRenewal(task);
      if (late !== null) return refused(late);
      this.store.addEvent(task.id, "sandbox", `Stopping and resuming sandbox ${sandboxId} to renew its expired GitHub login (boat.dev puts a fresh one in at a resume)`);
      const report = await provider.stop(sandboxId, signal);
      if (report.error) return refused(`boat didn't stop it (${clip(report.error, 200)})`);
      this.hooks.sandboxStopped?.(sandboxId);
    } catch (error) {
      return refused(`the stop failed (${clip(errorText(error), 200)})`);
    }
    // Up again only once it's stopped: a resume while it's still stopping would leave the old login.
    const deadline = Date.now() + RENEW_STOP_WAIT_MS;
    for (;;) {
      const now = await provider.findInfo(sandboxId, signal).catch(() => undefined);
      if (now === null) return { why: "the sandbox is gone", stopped: true };
      if (now !== undefined && !ACTIVE_STATES.has(now.state) && !TRANSITIONAL_STATES.has(now.state)) break;
      if (Date.now() >= deadline || signal?.aborted === true) {
        // Still up: nothing was lost, the ship goes on as if no stop was asked for.
        if (now !== undefined && ACTIVE_STATES.has(now.state)) return refused("boat didn't stop it in time");
        return { why: "it didn't finish stopping in time", stopped: true };
      }
      await delay(3_000, signal);
    }
    this.observedSandboxStates.set(sandboxId, "stopped");
    try {
      await this.wakeForShip(sandboxId, signal);
    } catch (error) {
      return { why: clip(errorText(error), 300).replace(/\.$/, ""), stopped: true };
    }
    return null;
  }

  /** Why a renewal mustn't stop the task's sandbox, from the plugin's own records: a task on it at work or about to be (this one too: a follow-up), or a move. */
  private workingForRenewal(task: Task): string | null {
    const sandboxId = task.sandboxId!;
    const tasks = this.store.liveSandboxTasks(sandboxId);
    if (!tasks.some((entry) => entry.id === task.id)) tasks.push(this.store.get(task.id) ?? task);
    for (const entry of tasks) {
      if (entry.status === "running" || entry.status === "starting" || this.sending.has(entry.id) || this.moves.has(entry.id)) {
        return entry.id === task.id ? "a turn started on the task" : "another task is working in it";
      }
    }
    return this.isMovingSandbox(sandboxId) ? "it's being moved" : null;
  }

  /** The task's sandbox got the uploader (or tried to): its prompts ask for uploads. */
  private hasEvidence(taskId: string): boolean {
    return this.store.latestEvent(taskId, "evidence") !== null;
  }

  private evidenceEnabled(settings: BoatSettings): boolean {
    return this.hooks.evidence !== undefined && settings.evidenceUploader.trim() !== "";
  }

  /**
   * Put \`evidence-upload\` into the sandbox. Never fatal: without it the
   * worker reports that uploads failed. Returns whether the brief should ask
   * for uploads.
   */
  private async installEvidence(taskId: string, sandboxId: string, settings: BoatSettings, signal: AbortSignal): Promise<boolean> {
    if (!this.evidenceEnabled(settings)) return false;
    try {
      const source = parseEvidenceSource(settings.evidenceUploader);
      if (source === null) return false;
      const script = await this.hooks.evidence!.script(source, signal);
      // The bundled uploader's variables are known; a custom script's are its own.
      const checkNames = source.kind === "builtin" ? BUILTIN_CONFIG_NAMES : [];
      const result = await this.sandboxProvider(sandboxId).exec(sandboxId, evidenceInstallScript(script, checkNames), { timeoutMs: 120_000, signal });
      const parsed = parseInstallResult(result.stdout, checkNames);
      if (result.exitCode !== 0 || parsed === null) {
        const detail = `${result.stderr}\n${result.stdout}`.trim().split("\n").slice(-3).join(" ");
        throw new Error(detail || `exit code ${result.exitCode}`);
      }
      this.store.addEvent(taskId, "evidence", installSummary(parsed, source));
    } catch (error) {
      if (signal.aborted) throw error;
      const message = errorText(error);
      this.hooks.log.warn(`evidence-upload install failed for ${taskId}: ${message}`);
      this.store.addEvent(taskId, "evidence", `Couldn't install evidence-upload: ${clip(message, 300)}`);
    }
    return true;
  }

  private async runTask(
    initial: Task,
    input: StartTaskInput,
    controller: AbortController,
    plan: {
      parent: Task | null;
      repo: string | null;
      checkout: CheckoutMode | null;
      provider: Provider;
      model: string | null;
      settings: BoatSettings;
      protect: string[];
      /** The project's instructions, added after the standing ones. */
      projectNotes: string[];
      /** A new sandbox's size, and the history note on where it came from. */
      sizing: { type: MachineType; note: string | null };
    },
  ): Promise<Task> {
    const { parent, repo, checkout, provider, model, settings, protect, projectNotes, sizing } = plan;
    const id = initial.id;
    const onOuterAbort = () => controller.abort();
    input.signal?.addEventListener("abort", onOuterAbort, { once: true });
    if(input.signal?.aborted)controller.abort();
    const signal = controller.signal;
    let release: () => void = () => undefined;
    let task = initial;
    let createdSandbox: string | null = null;
    let createdHost: string | null = null;
    // Stop as soon as the task is closed (or the plugin unloads).
    const stillWanted = () => {
      const current = this.store.get(id);
      if (signal.aborted || current?.status !== "starting") throw new DispatchCancelled();
      input.macRentalStart?.assertCurrent();
      input.macRecovery?.assertCurrent();
      if (initial.claudePaidContinuation === true && (current.claudePaidContinuation !== true || current.claudePaidContinuationRevoked === true)) throw new TaskError("This task's Claude continuation permission changed before dispatch.", "claude_continuation_revoked");
      if (input.nativeReview) { input.nativeReview.signal?.throwIfAborted(); this.assertNativeReviewSource(input.nativeReview.source); }
    };
    try {
      stillWanted();
      if (task.sandboxProvider === "instabox" && task.sandboxSystem !== "macos") {
        await this.hooks.preflight?.({agent:provider,runner:task.runner,environment:task.environment,newSandbox:surelyNewSandbox(input,parent,settings),provider:"instabox"});
        await this.sandboxProvider(task).assertTaskReady?.({agent:provider,runner:task.runner,repos:[task.repo,...task.extraRepos.map(r=>r.repo)].filter((r):r is string=>r!==null),signal,onWarning:message=>this.store.addEvent(id,"preflight-warning",message)});
      }
      // 1. Sandbox: reuse or create.
      let reuse: string | null = null;
      let sandbox!: Sandbox;
      const unlistedMacProviders = new Set<string>();
      const place = async () => {
        if (input.macRecovery) {
          // Recovery cannot wake, rent, or cancel the provider's release plan.
          sandbox = await input.macRecovery.validate(signal);
          stillWanted();
          reuse = sandbox.id;
          release = this.claim(sandbox.id);
          task = this.store.update(id,{sandboxId:sandbox.id,ownsSandbox:true}) ?? task;
          const lease=this.store.macLeases.held(sandbox.id).find(l=>l.provider===task.sandboxProvider);
          if (!lease) throw new TaskError("The existing physical lease could not be admitted; recovery stopped.","lease_unknown");
          const spec=macTaskResources(this.sandboxProvider(task),sizing.type);
          this.store.macLeases.attach(lease.id,id,spec.vcpus,spec.memMiB);
          this.store.addEvent(id,"mac-recovered",`Using the same allocated Mac ${sandbox.id}; its paid minimum and provider release schedule are unchanged.`);
          return;
        }
        reuse = await this.pickSandbox(input, parent, settings, signal);
        // Persistent Mac accounts still use one credential home per task.
        if (reuse?.startsWith("ownmac_")) reuse = null;
        if (task.sandboxSystem === "macos" && reuse === null) {
          const explicitRental=input.macRentalSelected===true || this.explicitMacRental(task)!==null;
          const own = explicitRental ? null : this.sandboxProviders.get("ownmac");
          const ownKnown=this.sandboxProviders.all.find(p=>p.id==="ownmac");
          if(!explicitRental && !own && ownKnown?.ownMacStatus)ownMacEvent(this.store,id,"ownmac-skipped",await ownKnown.ownMacStatus(),"Your Mac is off or not set up; checking the next Mac.");
          if (own && task.runner === "chat") {
            try {
              await own.assertTaskReady?.({agent:task.provider,runner:task.runner,repos:[task.repo,...task.extraRepos.map(r=>r.repo)].filter((r):r is string=>r!==null),signal});
              stillWanted();
              const owned = await (own.allocate ?? own.create)({name:`bb ${id}`,type:sizing.type,system:"macos",ttlSeconds:0,gitGuard:true,signal});
              this.store.update(id,{sandboxProvider:own.id});
              reuse = owned.id;
              createdSandbox = owned.id;
              if (own.waitReady) this.macPreparing.add(owned.id);
            } catch (error) { if(signal.aborted || ["creation_unknown","creation_allocated"].includes((error as {code?:string}).code ?? ""))throw error; ownMacEvent(this.store,id,"ownmac-skipped",{...(await own.ownMacStatus?.()),status:errorText(error)},"Your Mac skipped for this start."); this.store.addEvent(id,"sandbox-provider",`Your Mac unavailable: ${errorText(error)}. Checking approved rental routes.`); }
          }
          if (!reuse) reuse = await this.heldMacFor(task, sizing.type, parent, signal, unlistedMacProviders);
          task = this.store.get(id) ?? task;
        }
        stillWanted();
        if (reuse && this.macCleaning.has(reuse)) throw new TaskError("This Mac is cleaning up a failed start. Try again once cleanup finishes.", "sandbox_busy");
        this.sizes.assertSandboxNotResizing(reuse, "Start the task once the move is done, or in a new sandbox."); // sizes
        if (reuse !== null) {
          const leased = this.store.macLeases.held(reuse).length > 0;
          if ((leased || task.sandboxProvider === "ownmac") !== (task.sandboxSystem === "macos")) throw new TaskError("The sandbox system does not match this task.", "invalid_task");
          if (leased) {
            const lease = this.store.macLeases.held(reuse)[0]!;
            const open = new Set(this.store.liveSandboxTasks(reuse).filter(t => t.id !== id).map(t => t.id));
            const used = this.store.macLeases.tasks(lease.id).filter(t => open.has(t.taskId));
            const need = macTaskResources(this.sandboxProvider(task), sizing.type);
            if (open.size > used.length || used.reduce((n,t) => n+t.cpus,0)+need.vcpus > lease.cpus || used.reduce((n,t) => n+t.memoryMiB,0)+need.memMiB > lease.memoryMiB) throw new TaskError("This Mac lease has no room for another task.", "sandbox_full");
          }
          if (canHostMac(this.sandboxProvider(task))) {
            const current = await this.sandboxProvider(task).info(reuse, signal);
            if (current.system === "macos" && task.sandboxSystem !== "macos") throw new TaskError("Linux tasks cannot use a Mac sandbox.", "invalid_task");
          }
          if (task.sandboxSystem === "macos" && task.sandboxProvider !== "ownmac") {
            const lease = this.store.macLeases.held(reuse)[0]!;
            const info = await this.sandboxProvider(task).info(reuse, signal);
            if (lease.releaseAt || info.scheduledReleaseAt) {
              const provider = this.sandboxProvider(task);
              if (!provider.cancelLeaseRelease) throw new TaskError("This Mac is scheduled for release and cannot accept more work.", "sandbox_unavailable");
              await provider.cancelLeaseRelease(reuse, signal);
              this.store.macLeases.schedule(lease.id, null);
            }
          }
          await this.sandboxProvider(task).assertTaskReady?.({agent:task.provider,runner:task.runner,repos:[task.repo,...task.extraRepos.map(repo=>repo.repo)].filter((repo):repo is string=>repo!==null),sandboxId:reuse,signal,onWarning:message=>{this.store.addEvent(task.id,"preflight-warning",message);}});
          stillWanted();
          release = this.claim(reuse);
          sandbox = await this.ensureRunning(reuse, signal);
          stillWanted();
          task = this.store.update(id, { sandboxId: sandbox.id, ownsSandbox: false }) ?? task;
          this.store.addEvent(id, "sandbox", `Reusing sandbox ${sandbox.id}`);
        } else {
          if (task.sandboxSystem !== "macos" && this.sandboxProvider(task).id === "instabox") {
            await this.sandboxProvider(task).assertTaskReady?.({ agent: task.provider, runner: task.runner, repos: [task.repo, ...task.extraRepos.map(repo => repo.repo)].filter((repo): repo is string => repo !== null), signal, onWarning: message => { if (this.store.latestEvent(task.id, "preflight-warning")?.text !== message) this.store.addEvent(task.id, "preflight-warning", message); } });
          }
          sandbox = task.sandboxSystem === "macos" ? await this.createMacFor(task, sizing.type, signal, unlistedMacProviders,input.macRentalApproval,stillWanted) : await this.createSandbox({
            name: `bb ${id} ${slug(task.title)}`,
            type: sizing.type,
            environment: task.environment,
            snapshot: task.snapshot,
            sandboxProvider: this.sandboxProvider(task),
            signal,
          });
          task = this.store.get(id) ?? task;
          if ((sandbox.system === "macos") !== (task.sandboxSystem === "macos")) throw new TaskError("The created sandbox system does not match this task.", "invalid_task");
          createdSandbox = sandbox.id;
          stillWanted();
          if (task.sandboxSystem === "macos" && this.sandboxProvider(task).allocate && this.sandboxProvider(task).waitReady) this.macPreparing.add(sandbox.id);
          release = this.claim(sandbox.id);
          task = this.store.update(id, { sandboxId: sandbox.id, ownsSandbox: true }) ?? task;
          this.store.addEvent(id, "sandbox", `Created sandbox ${sandbox.id}${task.snapshot ? ` from snapshot ${task.snapshot}` : ""}`);
          if (sizing.note !== null) this.store.addEvent(id, "sandbox-size", sizing.note); // sizes
        }
        if (task.sandboxSystem === "macos" && task.sandboxProvider !== "ownmac") {
          const lease = this.store.macLeases.held(sandbox.id)[0];
          if (!lease) throw new TaskError(`${this.sandboxProvider(task).displayName} did not report the Mac lease; work cannot safely start.`, "lease_unknown");
          const spec = macTaskResources(this.sandboxProvider(task), sizing.type);
          this.store.macLeases.attach(lease.id, id, spec.vcpus, spec.memMiB);
        }
      };
      if (task.sandboxSystem === "macos") await this.withMacLock(place); else await place();
      this.hooks.changed([id]);
      stillWanted();
      // Allocation, ledger recording and task reservation were serialized.
      // SSH readiness and tooling installation must not block other placements
      // or the monitor's idle hand-back pass.
      if (createdSandbox && this.macPreparing.has(createdSandbox)) {
        try { sandbox = await this.sandboxProvider(task).waitReady!(createdSandbox,signal); stillWanted(); }
        finally { this.macPreparing.delete(createdSandbox); }
      }

      // 2. Repository checkout. A reviewer sharing the implementer's sandbox
      // reads the implementer's checkout as is; checking out again could
      // move the branch under unpushed work.
      let prepared: PreparedRepo | null = null;
      const sharesParentCheckout =
        parent !== null && reuse === parent.sandboxId && repo !== null && repo === parent.repo;
      if (sharesParentCheckout && task.sandboxSystem === "macos" && await this.sandboxWorkRuns(sandbox.id)) throw new TaskError("The implementer is working in this Mac workspace. Start the review once its turn ends.", "task_busy");
      if (sharesParentCheckout) {
        prepared = {
          path: parent.repoPath ?? `/home/user/work/${repo.split("/")[1] ?? "repo"}`,
          branch: parent.branch,
          baseBranch: parent.baseBranch,
        };
        task = this.store.update(id, { repoPath: prepared.path }) ?? task;
        this.store.addEvent(id, "repo", `Reviewing the checkout of task ${parent.id} at ${prepared.path}`);
      } else if (repo !== null && checkout !== null) {
        // Each task gets its own checkout, so tasks sharing a sandbox never
        // switch branches under each other.
        prepared = await this.prepareChecked(id, sandbox.id, repo, checkout, {
          signal,
          workDir: id,
          protect,
          alwaysProtect: alwaysProtectedBranches(settings.extraProtectedBranches),
          noPush: task.delivery === "push",
          environment: task.environment ?? settings.environment ?? null,
          // A fresh sandbox of our own: reuse the environment's checkout (deps installed).
          useEnvironmentCheckout: createdSandbox !== null,
        });
        stillWanted();
        // A worker that has to push (its branch, or later the ship) needs write access;
        // reviews and custom work that doesn't ship only read.
        if (prepared.canPush === false && (input.role === "implement" || (input.role === "custom" && task.delivery === "push"))) {
          throw new TaskError(
            `boat's GitHub access can read ${repo} but not push to it.`,
            "repo_read_only",
            `Your GitHub account needs write access to ${repo}, and boat needs access to it: connect GitHub on boat.dev → Environment and select ${repo} (GitHub → Settings → Applications → boat → Repository access, on ${repo.split("/")[0]}). Then try again.`,
          );
        }
        task =
          this.store.update(id, {
            repoPath: prepared.path,
            branch: prepared.branch ?? task.branch,
            // A known base (the project's, the parent's) wins over what the checkout guessed.
            baseBranch: task.baseBranch ?? prepared.baseBranch,
          }) ?? task;
        this.store.addEvent(id, "repo", `Checked out ${repo} at ${prepared.path} (${prepared.branch ?? "detached"})`);
      }

      // Other project repos, next to the main one on their base branch.
      const extras: { repo: string; baseBranch: string; path: string }[] = [];
      for (const extra of task.extraRepos) {
        if (sharesParentCheckout) {
          const known = parent?.extraRepos.find((entry) => entry.repo === extra.repo)?.path;
          if (known) extras.push({ repo: extra.repo, baseBranch: extra.baseBranch, path: known });
          continue;
        }
        const ready = await this.prepareChecked(
          id,
          sandbox.id,
          extra.repo,
          { kind: "default-branch", base: extra.baseBranch },
          {
            signal,
            workDir: id,
            protect,
            alwaysProtect: alwaysProtectedBranches(settings.extraProtectedBranches),
            useEnvironmentCheckout: createdSandbox !== null,
            noPush: task.delivery === "push",
            environment: task.environment ?? settings.environment ?? null,
          },
        );
        stillWanted();
        extras.push({ repo: extra.repo, baseBranch: extra.baseBranch, path: ready.path });
        this.store.addEvent(id, "repo", `Checked out ${extra.repo} at ${ready.path} (${extra.baseBranch})`);
      }
      if (!sharesParentCheckout && extras.length > 0) task = this.store.update(id, { extraRepos: extras }) ?? task;
      // Screenshots and recordings must outlive the sandbox: install the uploader.
      const evidence = input.evidence === false ? false : await this.installEvidence(id, sandbox.id, settings, signal);
      stillWanted();
      // The checkout may have found the base branch (repo default); protect it too.
      const briefProtect = [...new Set([...protect, ...(task.baseBranch ? [task.baseBranch] : [])])];

      // A sandbox with no bb machine (a boat conversation's) can't host a chat.
      if (task.runner === "chat" && task.sandboxSystem !== "macos" && reuse !== null && !(sharesParentCheckout && parent?.environmentId) && this.store.hostForSandbox(reuse) === null) {
        if (input.runner === "chat") {
          throw new TaskError(`Sandbox ${reuse} doesn't run bb, so a task chat can't start there.`, "sandbox_not_chat", "Use a new sandbox, or start it headless.");
        }
        task = this.store.update(id, { runner: "boat", model: boatModelId(provider, task.model), reasoningEffort: boatEffort(task.reasoningEffort) }) ?? task;
        this.store.addEvent(id, "runner", `Sandbox ${reuse} has no bb machine; running headless in boat`);
      }
      // What the sandbox is (new or reused), for the prompt (sizes).
      const sandboxLine = await this.sizes.atDispatch(task, sandbox, { created: createdSandbox !== null, requested: sizing.type, signal });
      stillWanted();

      // Automatic native review never starts against a stale completed turn/PR.
      if (input.nativeReview) {
        await input.nativeReview.beforeDispatch(id); stillWanted();
        // Verify only the new review sandbox; never probe or reprepare core's checkout.
        const head = await this.sandboxProvider(task).exec(sandbox.id, `GIT_OPTIONAL_LOCKS=0 git -C ${shellQuote(task.repoPath!)} rev-parse --verify HEAD | sed 's/^/BOAT_NATIVE_REVIEW_HEAD /'`, { timeoutMs: 10_000, signal });
        if (head.exitCode !== 0 || head.stdout.trim() !== `BOAT_NATIVE_REVIEW_HEAD ${input.nativeReview.source.head}`) throw new TaskError("The review checkout does not match the recorded pull request HEAD.", "review_source_changed");
        stillWanted();
      }
      if (input.macRecovery) { await input.macRecovery.validate(signal); stillWanted(); }
      // The head this review is about to read (push work: the implementer's own checkout).
      if (input.role === "review" && sharesParentCheckout && parent.delivery === "push") { await this.recordReviewStartHeads(id, parent); stillWanted(); }
      // A pull request's head when its review starts, read from GitHub.
      if (input.role === "review" && parent?.delivery === "pr" && parent.repo !== null && parent.prUrl !== null && this.hooks.autoDelivery?.(parent) === true) { await this.recordReviewStartPullRequest(id, parent); stillWanted(); }
      // 3. Dispatch the agent.
      const prompt = composeInitialPrompt({
        runner: task.runner,
        effort: task.reasoningEffort,
        taskId: id,
        role: input.role,
        title: task.title,
        brief: task.brief,
        workspace: {
          repo,
          repoPath: prepared?.path ?? null,
          branch: task.branch,
          baseBranch: task.baseBranch,
          prUrl: task.prUrl,
          extraRepos: extras,
          protectedBranches: briefProtect,
          delivery: task.delivery,
        },
        originalBrief: parent?.brief ?? null,
        tier: task.tier,
        provider,
        evidence,
        sandboxLine,
        extraInstructions: [
          settings.workerInstructions,
          ...projectNotes,
          this.claudeConsentInstructions(task),
          `Before your final report block, put this live card marker on its own line: ${taskMarker(task.role === "review" ? "review" : "task", task.id)}. Keep the report block intact.`,
          sharesParentCheckout
            ? "You share this sandbox and checkout with the task you review. Do not edit files, commit, push, or switch branches; only read, build, and test."
            : "",
        ]
          .filter((part) => part.trim() !== "")
          .join("\n\n"),
      });
      if (task.runner === "chat") {
        return await this.dispatchChat(task, input, {
          prompt,
          sandbox,
          reuse,
          parent,
          sharesParentCheckout,
          checkoutPath: prepared?.path ?? null,
          signal,
          stillWanted,
          onHost: (hostId) => {
            createdHost = hostId;
          },
        });
      }
      const conversationId = randomUUID();
      task = this.store.update(id, { conversationId }) ?? task;
      await this.assertScopedClaudeCurrent(initial, signal);
      stillWanted();
      const dispatch = await this.sandboxProvider(task).prompt({
        sandboxId: sandbox.id,
        conversationId,
        prompt,
        provider,
        model: task.model,
        reasoningEffort: task.reasoningEffort,
        signal,
      });
      const running = this.store.transition(id, ["starting"], {
        status: "running",
        conversationId: dispatch.conversationId,
        promptId: dispatch.promptId,
        model: dispatch.model ?? model,
        turns: 1,
        notifiedAt: null,
      });
      if (running === null) {
        // Closed while the prompt was in flight: stop the agent we just started.
        await this.sandboxProvider(task).interrupt(sandbox.id, dispatch.conversationId).catch(() => undefined);
        throw new DispatchCancelled();
      }
      this.store.addEvent(
        id,
        "dispatched",
        `Sent to ${provider} · ${modelLine(task.tier, dispatch.model ?? model, task.reasoningEffort, task.reason)}`,
      );
      this.hooks.changed([id]);
      return running;
    } catch (error) {
      const uncertainCreation=["creation_unknown","creation_allocated"].includes((error as {code?:string})?.code ?? "");
      if (!uncertainCreation && (error instanceof DispatchCancelled || (signal.aborted && this.store.get(id)?.status !== "starting"))) {
        // Closed mid-dispatch: clean up what we made and leave the status alone.
        release();
        await this.discardNew(id, createdSandbox, createdHost);
        this.hooks.changed([id]);
        return this.store.get(id) ?? task;
      }
      const transient = task.runner === "chat" && this.store.get(id)?.threadId === null ? retryableBootstrap(error) : null;
      const failure = transient ? new TaskError(bootstrapFailureMessage(transient), "bootstrap_retryable", "Retry starting this task after npm's registry recovers; no agent turn ran.") : error;
      const message = errorText(failure);
      if(uncertainCreation && this.store.get(id)?.status==="cancelled")this.store.update(id,{error:clip(message,4000)});
      if (task.runner === "boat" && settings.relay.paidClaudeFallback && settings.relay.paidClaudeHeadless && USAGE_LIMIT_PATTERN.test(message)) await this.hooks.usageRefused?.(provider);
      this.store.transition(id, ["starting"], { status: "failed", error: (failure as {code?:string}).code==="mac_rental_confirmation_required"?null:clip(message, 4000), finishedAt: new Date().toISOString() });
      this.store.addEvent(id, "failed", message, transient ? { source: "system", cause: "bootstrap_retryable", detail: `npm ${transient.code}; ${transient.attempts} installation attempts; no agent started` } : task.sandboxSystem==="macos" || (task.sandboxProvider && task.sandboxProvider!==DEFAULT_PROVIDER_ID) ? {source:"system",cause:(failure as {code?:string}).code ?? "provider_failed"} : {});
      this.hooks.changed([id]);
      // A scoped Claude task keeps its workspace for owner recovery.
      release();
      if (initial.claudePaidContinuation === true && task.sandboxId !== null) {
        this.store.addEvent(id, "claude-continuation-stopped", "Claude did not start. The task and workspace are preserved. Check the failure before continuing manually; no other provider will be started automatically.");
      } else await this.discardNew(id, createdSandbox, createdHost);
      if ((task.sandboxSystem==="macos" || (task.sandboxProvider && task.sandboxProvider !== DEFAULT_PROVIDER_ID)) && failure instanceof Error) {
        // Preserve the provider's error type/code while tools can return the live card.
        Object.defineProperty(failure,"taskId",{value:id,configurable:true});
      }
      throw failure;
    } finally {
      if (createdSandbox) this.macPreparing.delete(createdSandbox);
      release();
      input.signal?.removeEventListener("abort", onOuterAbort);
      if (this.dispatches.get(id) === controller) this.dispatches.delete(id);
    }
  }

  /** Remove what a failed or cancelled dispatch created (a machine takes its sandbox with it). */
  private async discardNew(taskId: string, sandboxId: string | null, hostId: string | null): Promise<void> {
    // An allocated rental survives failed admission, cancellation, and failed
    // app setup even if its ledger row is absent. Deleting here could discard
    // a paid physical lease, work, or credentials without an owner decision.
    const task=this.store.get(taskId);
    if (task?.sandboxSystem === "macos" && task.sandboxProvider !== "ownmac" && (sandboxId !== null || task.sandboxId !== null)) {
      this.store.addEvent(taskId,"mac-start-preserved",`Allocated Mac ${sandboxId ?? task.sandboxId} is preserved after startup stopped. Its provider release schedule and credentials are unchanged; billing may continue.`);
      return;
    }
    // An attach that was cut short (cancel, restart) may still have made a machine.
    if (hostId === null && sandboxId !== null && this.hooks.chat && this.store.get(taskId)?.runner === "chat") {
      hostId = await this.hooks.chat.findMachine(sandboxId).catch(() => null);
    }
    if (hostId !== null && this.hooks.chat) {
      const removed = await this.hooks.chat.removeMachine(hostId).then(
        () => true,
        (error) => {
          this.hooks.log.warn(`remove machine ${hostId}: ${errorText(error)}`);
          return false;
        },
      );
      if (removed) await this.dropMachineSources(hostId);
      await this.releaseTaskSources({ id: taskId, hostId });
      return;
    }
    if (sandboxId !== null) await this.releaseSandbox(sandboxId, taskId).catch(() => undefined);
  }

  /**
   * Open a task chat. In its checkout on a machine outside Personal, bb wants
   * a project source for that machine first: reuse the project's one there,
   * or add one. When that fails, the chat opens in Personal instead, still
   * under its orchestrator and in its section: the task never fails over a
   * source.
   */
  private async spawnTaskChat(args: ChatSpawn, stillWanted: () => void = () => undefined, signal: AbortSignal = this.hooks.lifecycle, beforeSpawn?:()=>Promise<unknown>): Promise<{ threadId: string; environmentId: string | null }> {
    const task = this.store.get(args.taskId);
    const assertConsent = async () => {
      if (task) await this.assertScopedClaudeCurrent(task, signal);
      await beforeSpawn?.();
      stillWanted();
    };
    if (task?.sandboxId) await this.codexHealth(this.sandboxProvider(task), task.sandboxId, args.provider, line => this.store.addEvent(task.id, "machine", line), signal);
    stillWanted();
    const chat = this.hooks.chat!;
    const { where, projectId } = args;
    if (where.kind !== "machine" || where.path === null || isPersonalProject(projectId)) { await assertConsent(); return chat.spawn(args); }
    let why: string | null = null;
    try {
      await this.ensureProjectSource(args.taskId, projectId!, where.hostId, where.path);
    } catch (error) {
      why = `Couldn't add the sandbox's checkout to bb project ${projectId}: ${clip(errorText(error), 300)}`;
    }
    stillWanted();
    if (why === null) {
      try {
        await assertConsent();
        const spawned = await chat.spawn(args);
        if (this.inPersonalFallback(args.taskId)) {
          this.store.addEvent(args.taskId, "project-chat", `Opened the chat in bb project ${projectId}; later chats in its workspace open there too.`);
        }
        return spawned;
      } catch (error) {
        if (!NO_PROJECT_SOURCE.test(errorText(error))) throw error;
        why = `bb refused the chat in project ${projectId}: ${clip(errorText(error), 300)}`;
      }
    }
    this.hooks.log.warn(`task ${args.taskId}: ${why}`);
    this.store.addEvent(args.taskId, "project-fallback", `${why.replace(/\.?$/, ".")} Opened the chat in Personal instead, still under its orchestrator.`);
    await assertConsent();
    return chat.spawn({ ...args, projectId: PERSONAL_PROJECT });
  }

  /** Reuse or add the project's source on the machine, and record it on the task. Throws when bb refuses. */
  private async ensureProjectSource(taskId: string, projectId: string, hostId: string, path: string): Promise<void> {
    const source = await this.hooks.chat!.ensureProjectSource({ taskId, projectId, hostId, path });
    const what = source.created
      ? `Added the sandbox's checkout to bb project ${projectId} (source ${source.sourceId})`
      : `bb project ${projectId} already has a source on the sandbox (${source.sourceId}${source.own ? "" : ", not added by Harbormaster: it stays"})`;
    // bb makes a project's first source its default; Boat never asks for that.
    const madeDefault = source.created && source.isDefault ? "; bb made it the project's default, since the project had no other source" : "";
    if (madeDefault) this.hooks.log.warn(`task ${taskId}: bb made source ${source.sourceId} the default of project ${projectId}`);
    this.store.addEvent(taskId, "project-source", `${what}${madeDefault}`);
  }

  /** The task's chat opened in Personal instead of its project (or shares a workspace there), and no later chat of it opened in the project. */
  private inPersonalFallback(taskId: string): boolean {
    // The whole history: a fallback stays in force however many events follow it.
    return this.store.latestEventOf(taskId, ["project-fallback", "project-chat"])?.kind === "project-fallback";
  }

  /** The bb project a task's next chat in its workspace opens in: the one its workspace is in. */
  private chatProject(task: Task): string | null {
    return this.inPersonalFallback(task.id) ? PERSONAL_PROJECT : task.projectId;
  }

  private isOpenTask(taskId: string): boolean {
    const task = this.store.get(taskId);
    return task !== null && OPEN_STATUSES.includes(task.status);
  }

  /**
   * A project source Boat added is in use while an open task (other than
   * `except`) is on its machine, whatever its chat (a review in the shared
   * workspace too), or opened with it and isn't on a machine yet (a move).
   */
  private sourceInUse(row: OwnProjectSource, except: string | null): boolean {
    if (row.taskIds.some((taskId) => taskId !== except && this.isOpenTask(taskId))) return true;
    return this.store.list({ statuses: OPEN_STATUSES, limit: 1000 }).some((task) => task.id !== except && task.hostId === row.hostId);
  }

  /**
   * A task is done with its machine's project sources (closed, or its chat
   * never opened): remove the ones Boat added there once no other open task
   * uses them. Never fatal: the sweep tries again.
   */
  private async releaseTaskSources(task: { id: string; hostId: string | null }): Promise<void> {
    await this.removeOwnSources((row) => row.taskIds.includes(task.id) || (task.hostId !== null && row.hostId === task.hostId), (row) => this.sourceInUse(row, task.id));
  }

  /** The machine is gone: every source Boat added for it goes too. */
  private async dropMachineSources(hostId: string): Promise<void> {
    await this.removeOwnSources((row) => row.hostId === hostId, () => false);
  }

  private async removeOwnSources(which: (row: OwnProjectSource) => boolean, inUse: (row: OwnProjectSource) => boolean): Promise<number> {
    const chat = this.hooks.chat;
    if (chat === undefined) return 0;
    let own: OwnProjectSource[];
    try {
      own = await chat.ownProjectSources();
    } catch (error) {
      this.hooks.log.warn(`project sources: ${errorText(error)}`);
      return 0;
    }
    let removed = 0;
    for (const row of own.filter(which)) if (await this.removeOwnSource(row, inUse)) removed += 1;
    return removed;
  }

  private async removeOwnSource(row: OwnProjectSource, inUse: (row: OwnProjectSource) => boolean): Promise<boolean> {
    let result;
    try {
      // Asked again inside the registry's lock, with its latest row.
      result = await this.hooks.chat!.removeProjectSource(row.sourceId, inUse);
    } catch (error) {
      this.hooks.log.warn(`remove project source ${row.sourceId}: ${errorText(error)}`);
      return false;
    }
    if (result === "last-source") this.hooks.log.info(`project source ${row.sourceId} is the last source of bb project ${row.projectId}; bb keeps it until the project has another`);
    if (result !== "removed") return false;
    for (const taskId of row.taskIds) {
      if (this.store.get(taskId) !== null) this.store.addEvent(taskId, "project-source", `Removed the sandbox's source from bb project ${row.projectId} (${row.sourceId})`);
    }
    return true;
  }

  /** The project-source sweep when it's due: the first call after a start, then every ten minutes (with or without open tasks). Never throws. */
  async sweepProjectSourcesIfDue(now = Date.now()): Promise<void> {
    if (this.hooks.chat === undefined || now - this.lastSourceSweep < SOURCE_SWEEP_MS) return;
    await this.sweepProjectSources(now).catch((error) => this.hooks.log.warn(`project source sweep: ${errorText(error)}`));
  }

  /**
   * Project sources Boat added that nothing needs any more: their machine is
   * gone, or no open task is on it (a close cut short, a restart). Returns
   * how many it removed.
   */
  async sweepProjectSources(now = Date.now()): Promise<number> {
    const chat = this.hooks.chat;
    if (chat === undefined) return 0;
    this.lastSourceSweep = now;
    let removed = 0;
    for (const row of await chat.ownProjectSources()) {
      let gone = false;
      if (this.sourceInUse(row, null)) {
        // Only bb's "no such machine" counts; an error leaves it for the next sweep.
        const machine = await chat.machineState(row.hostId).catch(() => undefined);
        gone = machine === null || machine?.phase === "destroyed";
        if (!gone) continue;
      }
      if (await this.removeOwnSource(row, (latest) => !gone && this.sourceInUse(latest, null))) removed += 1;
    }
    return removed;
  }

  /**
   * Start the worker as a regular bb chat: bb adopts the prepared sandbox as
   * a machine (or the chat joins the implementer's workspace), and the chat
   * nests under the orchestrator, which the plugin wakes when a turn ends.
   */
  private async dispatchChat(
    initial: Task,
    input: StartTaskInput,
    ctx: {
      prompt: string;
      sandbox: Sandbox;
      reuse: string | null;
      parent: Task | null;
      sharesParentCheckout: boolean;
      checkoutPath: string | null;
      signal: AbortSignal;
      stillWanted: () => void;
      onHost: (hostId: string) => void;
    },
  ): Promise<Task> {
    const chat = this.hooks.chat!;
    const id = initial.id;
    let task = initial;
    let where: ChatWhere;
    let hostId: string | null;
    let environmentId: string | null = null;
    if (ctx.sharesParentCheckout && ctx.parent !== null && ctx.parent.environmentId === null && ctx.parent.threadId !== null) {
      const known = (await chat.state(ctx.parent.threadId).catch(() => null))?.environmentId ?? null;
      if (known !== null) ctx.parent = this.store.update(ctx.parent.id, { environmentId: known }) ?? ctx.parent;
    }
    if (ctx.sharesParentCheckout && ctx.parent?.environmentId) {
      // A reviewer reading the implementer's checkout joins its workspace.
      environmentId = ctx.parent.environmentId;
      hostId = ctx.parent.hostId;
      where = { kind: "environment", environmentId };
    } else {
      hostId = ctx.reuse !== null ? (this.store.hostForSandbox(ctx.reuse) ?? (task.sandboxSystem === "macos" ? this.store.machineForSandbox(ctx.reuse) : null)) : null;
      if (hostId === null) {
        this.store.addEvent(id, "machine", "Installing bb on the sandbox (about a minute)");
        this.hooks.changed([id]);
        hostId = (await chat.attachMachine({ taskId: id, sandboxId: ctx.sandbox.id, signal: ctx.signal, ...(task.sandboxSystem==="macos" && task.sandboxProvider!=="ownmac" ? {keepSandbox:true}:{}), ...(input.macRecovery ? {recoveryLease:{...ctx.sandbox.mac!,scheduledReleaseAt:ctx.sandbox.scheduledReleaseAt ?? null}}:{}), ...this.machineProviderFor(task) })).hostId;
        ctx.onHost(hostId);
        this.store.addEvent(id, "machine", `The sandbox is bb machine ${hostId}`);
      }
      where = { kind: "machine", hostId, path: ctx.checkoutPath };
    }
    task = this.store.update(id, { hostId }) ?? task;
    ctx.stillWanted();
    let projectId = input.projectId ?? null;
    if (where.kind === "environment" && ctx.parent !== null && !isPersonalProject(projectId) && this.inPersonalFallback(ctx.parent.id)) {
      // The shared workspace is in Personal, where the parent's chat fell back to.
      projectId = PERSONAL_PROJECT;
      this.store.addEvent(id, "project-fallback", `Opened the chat in Personal, like task ${ctx.parent.id}'s chat whose workspace it shares.`);
    }
    const spawned = await this.spawnTaskChat(
      {
        taskId: id,
        title: this.chatTitle(task),
        prompt: ctx.prompt,
        provider: task.provider,
        model: task.model,
        effort: task.reasoningEffort,
        parentThreadId: this.parentChat(task),
        projectId,
        where,
      },
      ctx.stillWanted,
      ctx.signal,
      input.macRecovery ? ()=>input.macRecovery!.validate(ctx.signal,hostId ?? undefined) : undefined,
    ).catch((error: unknown) => {
      // Joining another task's workspace: bb's refusal can be a bare "Something went wrong". Say whose and what to do.
      if (where.kind !== "environment" || ctx.parent === null || error instanceof DispatchCancelled || ctx.signal.aborted) throw error;
      throw new TaskError(
        `Couldn't open this task's chat in task ${ctx.parent.id}'s workspace on sandbox ${ctx.sandbox.id}: ${clip(errorText(error), 300) || "bb gave no reason"}.`,
        "workspace_unavailable",
        `Start it in a new sandbox instead (sandbox "new"), or once task ${ctx.parent.id}'s turn is over.`,
      );
    });
    this.store.addEvent(id, "chat", spawned.threadId);
    this.recordChat(id, spawned.threadId, task.provider, task.model, task.reasoningEffort);
    const running = this.store.transition(id, ["starting"], {
      status: "running",
      threadId: spawned.threadId,
      environmentId: spawned.environmentId ?? environmentId,
      promptId: chatTurnMarker(),
      turns: 1,
      notifiedAt: null,
    });
    if (running === null) {
      // Closed while the chat was being opened.
      await chat.stop(spawned.threadId).catch(() => undefined);
      await chat.archive(spawned.threadId).catch(() => undefined);
      throw new DispatchCancelled();
    }
    this.store.addEvent(id, "dispatched", `Opened a ${task.provider} chat · ${modelLine(task.tier, task.model, task.reasoningEffort, task.reason)}`);
    this.hooks.changed([id]);
    return running;
  }

  /**
   * Work runs in this sandbox: a task's turn (running or starting), or what
   * bb reports on its machine (a chat's turn, waiting messages, background
   * work; a machine bb can't read counts as busy), which the task's own
   * status can miss (a message typed into its chat).
   */
  private async sandboxWorkRuns(sandboxId: string): Promise<boolean> {
    const tasks = this.store.liveSandboxTasks(sandboxId);
    return tasks.some((task) => task.status === "running" || task.status === "starting") || (await this.machineBusy(tasks));
  }

  // Your Mac is checked before this lease placement path. Monthly providers
  // can expose already held capacity here; only day providers allocate.
  private readonly macPreparing = new Set<string>();
  private readonly macCleaning = new Set<string>();
  private macLock: Promise<unknown> = Promise.resolve();
  private withMacLock<T>(run: () => Promise<T>): Promise<T> {
    const next = this.macLock.then(run, run);
    this.macLock = next.catch(() => undefined);
    return next;
  }

  private async heldMacFor(task: Task, type: MachineType, parent: Task | null, signal?: AbortSignal, unlisted = new Set<string>()): Promise<string | null> {
    for (const provider of this.macProviders(task.sandboxProvider ?? DEFAULT_PROVIDER_ID)) {
      if (!this.sandboxProviders.get(provider.id) || (provider.caps.headlessAgentRunner === false && task.runner !== "chat")) continue;
      let machines: Sandbox[];
      try { machines = await provider.list({ all: true, signal }); }
      catch (error) {
        // An unconfirmed held lease prevents a second rental. An unavailable
        // empty provider may give way to the other provider.
        if (this.store.macLeases.held().some(l => l.provider === provider.id)) throw error;
        unlisted.add(provider.id);
        continue;
      }
      if (provider.id !== "instabox") this.store.macLeases.reconcile(provider.id, new Set(machines.map(m => m.id)));
      else for (const lease of this.store.macLeases.held().filter(l=>l.provider===provider.id)) {
        // A list can predate allocation or hand-back. Confirm each physical
        // lease before admitting reuse or considering another rental.
        const current=await provider.info(lease.machineId,signal);
        machines=machines.filter(machine=>machine.id!==lease.machineId);
        machines.push(current);
      }
      if (provider.id === "instabox") for (const machine of [...machines]) {
        if (machine.system!=="macos" || machine.mac || !ACTIVE_STATES.has(machine.state)) continue;
        const current=await provider.info(machine.id,signal);
        machines=machines.filter(row=>row.id!==machine.id);
        machines.push(current);
      }
      if (provider.id === "instabox" && machines.some(machine=>(machine.system==="macos" && ACTIVE_STATES.has(machine.state) && !machine.mac) || (machine.mac && !this.store.macLeases.held(machine.id).some(lease=>lease.provider===provider.id && Date.parse(lease.startedAt)===Date.parse(machine.mac!.startedAt))))) {
        throw new TaskError("Instabox reports an allocated physical Mac lease that the ledger cannot admit. Inspect that existing machine; Harbormaster will not rent another Mac.","lease_unknown");
      }
      const need = macTaskResources(provider, type);
      for (const lease of this.store.macLeases.held()) {
        if (lease.provider !== provider.id || this.macPreparing.has(lease.machineId) || this.macCleaning.has(lease.machineId) || this.isMovingSandbox(lease.machineId) || this.sizes.isResizing(lease.machineId)) continue;
        if (!machines.some(m => m.id === lease.machineId && (ACTIVE_STATES.has(m.state) || m.state === "stopped"))) continue;
        if (parent?.sandboxId === lease.machineId && await this.sandboxWorkRuns(lease.machineId)) continue;
        const open = new Set(this.store.liveSandboxTasks(lease.machineId).map(t => t.id));
        const reservations = this.store.macLeases.tasks(lease.id).filter(t => open.has(t.taskId));
        // Unknown attached tasks consume the whole machine until reconciled.
        if (open.size > reservations.length) continue;
        if (reservations.reduce((n,t) => n+t.cpus,0)+need.vcpus > lease.cpus || reservations.reduce((n,t) => n+t.memoryMiB,0)+need.memMiB > lease.memoryMiB) continue;
        try { await provider.assertTaskReady?.({agent:task.provider,runner:task.runner,repos:[task.repo,...task.extraRepos.map(repo=>repo.repo)].filter((repo):repo is string=>repo!==null),sandboxId:lease.machineId,signal,onWarning:message=>{this.store.addEvent(task.id,"preflight-warning",message);}}); }
        catch (error) { this.store.addEvent(task.id,"sandbox-provider",`${provider.displayName} held Mac cannot run this task: ${errorText(error)}`); continue; }
        if(this.store.latestEvent(task.id,"ownmac-skipped") || task.sandboxProvider==="ownmac") ownMacEvent(this.store,task.id,"ownmac-fallback",{provider:provider.id,label:provider.displayName,monthly:provider.macLeaseKind==="monthly",paidUntil:lease.paidUntil},"Using existing Mac capacity; no new rental.");
        if (provider.id !== task.sandboxProvider) {
          this.store.update(task.id, { sandboxProvider: provider.id });
          this.store.addEvent(task.id, "sandbox-provider", `Using a held ${provider.displayName} Mac lease before renting another.`);
        }
        return lease.machineId;
      }
    }
    return null;
  }

  private explicitMacRental(task:Task):string|null {
    const selected=this.store.ownMacEventData(task.id,"ownmac-rental-selection") as {provider?:unknown}|null;
    if(typeof selected?.provider==="string")return selected.provider;
    return this.projectMacRental(task);
  }
  private projectMacRental(task:Task):string|null {
    const choice=governingProject(this.hooks.projects?.() ?? [],task.boatProject,task.repo)?.sandboxProvider;
    return choice && choice!=="ownmac" && this.sandboxProviders.all.some(p=>p.id===choice && canHostMac(p) && p.macLeaseKind!=="monthly")?choice:null;
  }
  private macProviders(preferred: string): SandboxProvider[] {
    const first = this.sandboxProviders.all.find(provider => provider.id === preferred) ?? this.sandboxProviders.forTask({ sandboxProvider: preferred });
    return [first, ...this.sandboxProviders.all.filter(provider => provider.id !== preferred && canHostMac(provider))].filter(provider=>provider.id !== "ownmac").sort((a,b)=>Number(b.macLeaseKind === "monthly")-Number(a.macLeaseKind === "monthly"));
  }

  private async macRentalChoices(task:Task,type:MachineType,signal:AbortSignal,unlisted=new Set<string>()):Promise<Pick<OwnMacNotice,"offers"|"unavailable"|"recommendedQuoteId"|"recommendationReason">> {
    const offers:MacRentalQuote[]=[], unavailable:NonNullable<OwnMacNotice["unavailable"]>=[];
    for(const provider of this.macProviders(task.sandboxProvider ?? DEFAULT_PROVIDER_ID)) {
      if(provider.macLeaseKind==="monthly" || !canHostMac(provider))continue;
      signal.throwIfAborted();
      try {
        if(!this.sandboxProviders.get(provider.id))throw new TaskError("Provider is not enabled or configured.","provider_unavailable");
        if(provider.caps.headlessAgentRunner===false && task.runner!=="chat")throw new TaskError("Needs task chats and bb Connect.","chat_required");
        await this.hooks.preflight?.({agent:task.provider,runner:task.runner,environment:provider.caps.environments?task.environment:null,newSandbox:true,...(provider.id===DEFAULT_PROVIDER_ID?{}:{provider:provider.id})});
        if(unlisted.has(provider.id))throw new TaskError("Machine list could not be confirmed.","provider_unavailable");
        await provider.assertTaskReady?.({agent:task.provider,runner:task.runner,system:"macos",repos:[task.repo,...task.extraRepos.map(r=>r.repo)].filter((r):r is string=>r!==null),signal,onWarning:message=>this.store.addEvent(task.id,"preflight-warning",message)});
        // Specialized rental models already check per-model stock and quota.
        // A generic capacity summary can otherwise hide missing live pricing.
        if (!provider.macRentalModels) {
          const capacity=await provider.capacity(signal);
          if(capacity.canStart===false)throw new TaskError(capacity.blockedReason ?? "No new rental capacity is available.","at_capacity");
        }
        const need=macTaskResources(provider,type);
        const models=await (provider.macRentalModels ? provider.macRentalModels(signal) : provider.macModels?.(signal)) ?? [];
        for(const model of models) {
          if(model.unavailableReason){unavailable.push({provider:provider.id,label:`${provider.displayName} · ${model.label}`,reason:model.unavailableReason});continue;}
          if(model.cpus<need.vcpus || model.memoryMiB<need.memMiB)continue;
          const parsed=macRentalQuoteSchema.safeParse({id:randomUUID(),provider:provider.id,label:provider.displayName,model:model.id,modelLabel:model.label,cpus:model.cpus,memoryMiB:model.memoryMiB,...(model.region?{region:model.region}:{}),checkedAt:new Date().toISOString(),minimumCost:model.minimumCost,hourPrice:model.hourPrice,minimumHours:model.minimumHours,currency:model.currency,expiresAt:new Date(Date.now()+600000).toISOString()});
          if(parsed.success)offers.push(parsed.data);
        }
        if(!offers.some(q=>q.provider===provider.id) && !unavailable.some(q=>q.provider===provider.id))throw new TaskError("No usable Mac model with confirmed pricing and availability.","at_capacity");
      } catch(error) {
        if(signal.aborted)throw error;
        unavailable.push({provider:provider.id,label:provider.displayName,reason:errorText(error)});
      }
    }
    const preference=this.explicitMacRental(task);
    const preferred=offers.filter(q=>q.provider===preference);
    const pool=preferred.length?preferred:offers;
    const first=pool[0];
    if(!first)return {offers,unavailable};
    // Without a task duration or FX estimate, a price recommendation must be
    // no more expensive for both the paid minimum and the ongoing hourly rate.
    const mixed=pool.some(q=>q.currency!==first.currency || q.minimumHours!==first.minimumHours);
    const winners=mixed?[]:pool.filter(candidate=>!pool.some(other=>
      other.minimumCost<=candidate.minimumCost && other.hourPrice<=candidate.hourPrice &&
      (other.minimumCost<candidate.minimumCost || other.hourPrice<candidate.hourPrice)));
    const cheaper=winners.length===1?winners[0]:undefined;
    const selection=this.store.ownMacEventData(task.id,"ownmac-rental-selection") as {model?:unknown}|null;
    const recommended=preferred.length
      ? preferred.find(q=>q.model===selection?.model) ?? cheaper ?? first
      : cheaper;
    let recommendationReason:string;
    if(preferred.length)recommendationReason=`${selection?"Task choice":"Project preference"}: ${recommended!.label}. Prices are shown in their quoted currencies.`;
    else if(mixed)recommendationReason="Different currencies or minimum durations are shown without conversion. Choose the terms that suit this task.";
    else if(cheaper && pool.length===1)recommendationReason="Only eligible live offer with confirmed pricing.";
    else if(cheaper)recommendationReason=`Lowest comparable minimum and ongoing rate in ${cheaper.currency} for ${cheaper.minimumHours} h minimum.`;
    else if(pool.every(q=>q.minimumCost===first.minimumCost && q.hourPrice===first.hourPrice))recommendationReason="These offers have the same minimum total and ongoing rate. Choose the provider and model for this task.";
    else recommendationReason="A lower minimum total trades against a higher ongoing rate. Choose for your expected rental duration.";
    const preferredFailure=unavailable.find(option=>option.provider===preference);
    return {offers,unavailable,...(recommended?{recommendedQuoteId:recommended.id}:{}),recommendationReason:preference && !preferred.length?`${preferredFailure?.label ?? preference} is unavailable: ${preferredFailure?.reason ?? "No eligible confirmed model."} ${recommendationReason}`:recommendationReason};
  }

  private saveMacRentalChoices(task:Task,choices:Awaited<ReturnType<BoatService["macRentalChoices"]>>,selected?:MacRentalQuote) {
    ownMacEvent(this.store,task.id,"ownmac-rental-choices",choices,`Current task-scoped Mac rental options; nothing was rented.${choices.unavailable?.length?` Unavailable: ${choices.unavailable.map(p=>`${p.label}: ${p.reason}`).join("; ")}`:""}`);
    // A stable initial selection is separate from a recommendation. Mixed
    // currencies and cost tradeoffs still need an actionable, exact quote.
    const offer=selected ?? choices.offers?.find(q=>q.id===choices.recommendedQuoteId) ?? choices.offers?.[0];
    ownMacEvent(this.store,task.id,"ownmac-rental-offer",offer ?? null,"A new rental needs approval; nothing was rented.");
    this.hooks.changed([task.id]);
  }

  private sameMacPrice(a:MacRentalQuote,b:MacRentalQuote):boolean {
    return a.provider===b.provider && a.model===b.model && a.currency===b.currency && a.minimumCost===b.minimumCost && a.hourPrice===b.hourPrice && a.minimumHours===b.minimumHours;
  }

  private async createMacFor(task: Task, type: MachineType, signal: AbortSignal, unlisted = new Set<string>(), approval?:MacRentalQuote,assertCurrent?:()=>void): Promise<Sandbox> {
    const choices=await this.macRentalChoices(task,type,signal,unlisted);
    const current=approval ? choices.offers?.find(q=>q.provider===approval.provider && q.model===approval.model) : undefined;
    if(!approval || !current || !this.sameMacPrice(approval,current) || Date.parse(approval.expiresAt)<=Date.now()) {
      this.saveMacRentalChoices(task,choices,current);
      if(!choices.offers?.length)throw new TaskError(`No Mac day-lease provider is available. ${choices.unavailable?.map(p=>`${p.label}: ${p.reason}`).join(" ")}`,"provider_unavailable");
      if(task.orchestratorThreadId)await this.hooks.tell?.(task.orchestratorThreadId,taskMarker("task",task.id));
      const recommended=current ?? choices.offers.find(q=>q.id===choices.recommendedQuoteId) ?? choices.offers[0]!;
      throw new TaskError(`Rent a Mac for “${task.title}”? ${recommended.label}: ${recommended.currency} ${recommended.minimumCost.toFixed(2)} minimum for ${recommended.minimumHours} h, then ${recommended.hourPrice.toFixed(2)} / h. Nothing was rented.`,"mac_rental_confirmation_required");
    }
    const provider=this.sandboxProviders.get(approval.provider);
    if(!provider)throw new TaskError("The selected provider is unavailable. Nothing was rented.","provider_unavailable");
    // Approval permits exactly this provider and model. Even a definite create
    // rejection must not silently authorize another provider; unknown outcomes
    // propagate unchanged and prevent a second allocation.
    // Persist the approved route before an API call can have an unknown outcome.
    this.store.update(task.id,{sandboxProvider:provider.id});
    ownMacEvent(this.store,task.id,"ownmac-rental-approved",approval,"The existing owner approval permits exactly these rental terms and this model.");
    let sandbox:Sandbox;
    try {
      sandbox=await this.createSandbox({name:`bb ${task.id} ${slug(task.title)}`,type,system:"macos",environment:task.environment,snapshot:task.snapshot,sandboxProvider:provider,macCostLimit:approval,allocateOnly:Boolean(provider.allocate && provider.waitReady),signal,assertCurrent});
    } catch (error) {
      const allocated=error as {code?:string;machineId?:unknown;leaseId?:unknown};
      if (allocated.code==="creation_allocated" && typeof allocated.machineId==="string" && allocated.machineId) {
        ownMacEvent(this.store,task.id,"ownmac-allocation",{machineId:allocated.machineId,provider:provider.id,...(typeof allocated.leaseId==="string"?{leaseId:allocated.leaseId}:{})},"The provider allocated this Mac, but local lease admission failed. The machine is preserved.");
      }
      throw error;
    }
    ownMacEvent(this.store,task.id,"ownmac-allocation",{machineId:sandbox.id,provider:provider.id,...(sandbox.mac?{leaseId:sandbox.mac.leaseId,startedAt:sandbox.mac.startedAt,ledgerLeaseId:instaboxLeaseInput(this.store.macLeases,sandbox)?.id}:{})},"The provider allocated this Mac. App startup has not completed.");
    this.store.update(task.id,{sandboxProvider:provider.id});
    return sandbox;
  }

  private async tellOwnMacDisconnect(task:Task) {
    const previous=this.store.ownMacEventData(task.id,"ownmac-disconnect") as {promptId?:string}|null;
    if(previous && previous.promptId===task.promptId)return;
    ownMacEvent(this.store,task.id,"ownmac-disconnect",{promptId:task.promptId},"Your Mac stopped answering during this task. The work was not moved or replayed.");
    // A send to the worker would enqueue another agent turn. Publish a live
    // chat notice instead; only the orchestrator receives a normal task card.
    this.hooks.changed([task.id]);
    if(task.orchestratorThreadId && task.orchestratorThreadId!==task.threadId)await this.hooks.tell?.(task.orchestratorThreadId,taskMarker("task",task.id)).catch(()=>undefined);
  }
  async ownMacNotice(task:Task):Promise<OwnMacNotice|null> {
    const own=this.sandboxProviders.all.find(p=>p.id==="ownmac");
    const cleanup=own?.ownMacCleanup?.();
    const notice=ownMacTaskNotice(this.store,task);
    if(notice)notice.canWaitForOwnMac=this.projectMacRental(task)===null;
    if(notice?.refusal) {const state=await own?.ownMacStatus?.();if(state?.code!==notice.refusal)delete notice.refusal;}
    if(task.sandboxId && cleanup?.taskIds.includes(task.sandboxId)) {
      const state=await own?.ownMacStatus?.();
      return {...(notice ?? {taskId:task.id,title:task.title,alias:state?.alias ?? "",reason:"cleanup"}),cleanup};
    }
    const disconnected=this.store.latestEvent(task.id,"ownmac-disconnect");
    if(disconnected)return {...(notice ?? {taskId:task.id,title:task.title,alias:(await own?.ownMacStatus?.())?.alias ?? "",reason:"disconnected"}),disconnect:"Your Mac stopped answering during this task. Harbormaster has not moved or replayed the work. Restore access and inspect this task before retrying."};
    if(task.sandboxId && cleanup && !cleanup.failed && this.store.latestEvent(task.id,"credential-cleanup-failed"))return {...(notice ?? {taskId:task.id,title:task.title,alias:"",reason:"cleanup"}),cleanup};
    return notice;
  }
  private readonly ownMacRestarts=new Set<string>();
  private readonly ownMacStarts=new Map<string,{controller:AbortController;replacementId:string|null}>();
  private readonly ownMacAnswers=new Set<string>();
  private pendingMacRental(id:string):{task:Task;notice:OwnMacNotice} {
    const task=this.mustGet(id),notice=ownMacTaskNotice(this.store,task);
    if(task.status!=="failed" || task.turns!==0 || task.sandboxId || task.hostId || !notice || (!notice.offer && !notice.offers) || notice.answer==="failed" || notice.replacementId || this.ownMacRestarts.has(task.id) || this.ownMacAnswers.has(task.id))throw new TaskError("This task cannot be replayed. Inspect its existing work before starting another task.","task_busy");
    return {task,notice};
  }
  /** Read-only provider checks and quote persistence, never an allocation. */
  async refreshMacRentalOffers(id:string):Promise<OwnMacNotice> {
    const {task,notice}=this.pendingMacRental(id);
    this.ownMacAnswers.add(task.id);
    try {
      const choices=await this.macRentalChoices(task,task.startOptions?.machineType ?? "default",this.hooks.lifecycle);
      const selected=choices.offers?.find(q=>q.provider===notice.offer?.provider && q.model===notice.offer?.model);
      this.saveMacRentalChoices(task,choices,selected);
      return (await this.ownMacNotice(task))!;
    } finally {this.ownMacAnswers.delete(task.id);}
  }
  /** Select a fresh displayed quote on this request without changing project routing. */
  async selectMacRentalOffer(id:string,quoteId:string):Promise<OwnMacNotice> {
    const {task,notice}=this.pendingMacRental(id);
    this.ownMacAnswers.add(task.id);
    try {
      const selected=(notice.offers ?? (notice.offer?[notice.offer]:[])).find(q=>q.id===quoteId);
      if(!selected)throw new TaskError("The rental quote changed. Refresh options and review their current cost.","mac_price_changed");
      const choices=await this.macRentalChoices(task,task.startOptions?.machineType ?? "default",this.hooks.lifecycle);
      const current=choices.offers?.find(q=>q.provider===selected.provider && q.model===selected.model);
      if(!current || !this.sameMacPrice(selected,current) || Date.parse(selected.expiresAt)<=Date.now()) {
        this.saveMacRentalChoices(task,choices,current);
        throw new TaskError("The rental price, availability or quote changed. Review current options. Nothing was rented.","mac_price_changed");
      }
      // Keep IDs stable for the current displayed set, so a double click is
      // idempotent. Live revalidation above checks the exact selected model.
      const displayed=notice.offers ?? [selected];
      ownMacEvent(this.store,task.id,"ownmac-rental-selection",{provider:selected.provider,model:selected.model},"The owner selected this rental route for this task only. Nothing was rented.");
      this.saveMacRentalChoices(task,{...choices,offers:displayed,recommendedQuoteId:notice.recommendedQuoteId},selected);
      return (await this.ownMacNotice(task))!;
    } finally {this.ownMacAnswers.delete(task.id);}
  }
  async answerOwnMacRental(id:string,answer:"rent"|"wait"|"queue",quoteId?:string):Promise<string|null> {
    const {task,notice}=this.pendingMacRental(id);
    this.ownMacAnswers.add(task.id);
    try {
      if(answer==="queue") {
        ownMacEvent(this.store,task.id,"ownmac-rental-answer",{answer},"Kept queued. No task or rental will start until the owner chooses a route.");
        this.hooks.changed([task.id]);return null;
      }
      if(answer==="wait") {
        if(this.projectMacRental(task))throw new TaskError("This project's Runs on selects a rented Mac. Choose Your Mac in Runs on before waiting for it.","invalid_task");
        ownMacEvent(this.store,task.id,"ownmac-rental-selection",null,"The owner chose to wait for Your Mac instead of the selected rental.");
        ownMacEvent(this.store,task.id,"ownmac-rental-answer",{answer},"Waiting for your Mac.");this.hooks.changed([id]);return null;
      }
      if(!notice.offer || quoteId!==notice.offer.id)throw new TaskError("The rental quote changed. Review its current cost first.","mac_price_changed");
      const choices=await this.macRentalChoices(task,task.startOptions?.machineType ?? "default",this.hooks.lifecycle);
      const current=choices.offers?.find(q=>q.provider===notice.offer!.provider && q.model===notice.offer!.model);
      if(!current || !this.sameMacPrice(notice.offer,current) || Date.parse(notice.offer.expiresAt)<=Date.now()) {
        this.saveMacRentalChoices(task,choices,current);
        throw new TaskError("The rental price, availability or quote changed. Review its current cost first. Nothing was rented.","mac_price_changed");
      }
      return await this.restartOwnMacTask(task,notice.offer,"rent");
    } finally {this.ownMacAnswers.delete(task.id);}
  }
  private async restartOwnMacTask(task:Task,approval:MacRentalQuote|undefined,answer:"rent"|"auto"):Promise<string|null> {
    if(this.ownMacRestarts.has(task.id) || this.store.get(task.id)?.status!=="failed")throw new TaskError("This task start is already being handled.","task_busy");
    this.ownMacRestarts.add(task.id);
    const start={controller:new AbortController(),replacementId:null as string|null};
    this.ownMacStarts.set(task.id,start);
    const signal=AbortSignal.any([start.controller.signal,this.hooks.lifecycle]);
    const assertCurrent=()=>{
      const source=this.store.get(task.id);
      const notice=source ? ownMacTaskNotice(this.store,source) : null;
      if(signal.aborted || source?.status!=="failed" || source.turns!==0 || source.sandboxId || source.hostId || !notice || (!notice.offer && !notice.offers) || notice.replacementId!==(start.replacementId ?? undefined))throw new TaskError("This rental request was cancelled or changed before the task could start.","task_busy");
    };
    try {
      const project=governingProject(this.hooks.projects?.() ?? [],task.boatProject,task.repo);
      const replacement=await this.startTask({title:task.title,brief:task.brief,role:task.role,parentTaskId:task.parentTaskId,repo:task.repo,branch:task.branch,baseBranch:task.baseBranch,provider:task.provider,model:task.model,tier:task.tier as Tier|null,reasoningEffort:task.reasoningEffort,userApproved:this.store.latestEvent(task.id,"approval")!==null,runner:task.runner,purpose:task.purpose,compactTitle:task.compactTitle,projectId:task.projectId,environment:task.environment,snapshot:task.snapshot ?? "none",project:project ? {...toOrchestratorProject(normalizeProject({...project,delivery:task.delivery,repos:task.repo?[{repo:task.repo,baseBranch:task.baseBranch ?? "main"},...task.extraRepos]:project.repos.map(r=>({...r,baseBranch:(r as ProjectRepo).baseBranch ?? "main"}))})),...(!task.repo?{repos:[]}: {})} : undefined,orchestratorThreadId:task.orchestratorThreadId,sandboxSystem:"macos",machineType:task.startOptions?.machineType,confirmUntrustedChat:task.startOptions?.confirmUntrustedChat,macRentalApproval:approval,macRentalSelected:Boolean(this.store.ownMacEventData(task.id,"ownmac-rental-selection")),signal,macRentalStart:{assertCurrent,inserted:id=>{
        start.replacementId=id;
        // Persist consumption before any allocation, including across reloads.
        ownMacEvent(this.store,task.id,"ownmac-rental-answer",{answer,replacementId:id},"Starting the linked task; this rental request cannot be approved again.");
        this.hooks.changed([task.id,id]);
      }},subscriptionGuard:{
        check:async(provider,settings,runner)=>{assertCurrent();await this.assertSubscriptionRoom(provider,{settings,runner,projectId:task.boatProject,repo:task.repo,signal});assertCurrent();},
        assertCurrent,
      }});
      assertCurrent();
      const actualAnswer=replacement.sandboxProvider==="ownmac"?"auto":answer;
      ownMacEvent(this.store,task.id,"ownmac-rental-answer",{answer:actualAnswer,replacementId:replacement.id},actualAnswer==="auto"?"Your Mac is back; the task starts there.":"Rental choice accepted.");
      this.store.transition(task.id,["failed"],{status:"cancelled"});this.hooks.changed([task.id,replacement.id]);return replacement.id;
    } catch(error) {
      const replacementId=typeof (error as {taskId?:unknown}).taskId==="string"?(error as {taskId:string}).taskId:start.replacementId ?? undefined;
      if(replacementId || this.store.get(task.id)?.status==="failed")ownMacEvent(this.store,task.id,"ownmac-rental-answer",replacementId?{answer:"failed",replacementId}:{},replacementId?"The start failed; inspect the replacement before retrying.":"The start stopped before a new task or rental was created. Review the error before trying again.");
      if(replacementId)this.store.transition(task.id,["failed"],{status:"cancelled"});
      this.hooks.changed([task.id]);throw error;
    } finally {this.ownMacRestarts.delete(task.id);this.ownMacStarts.delete(task.id);}
  }
  private lastOwnMacCleanupCheck=0;
  private ownMacNoticeDelivery:Promise<void>=Promise.resolve();
  deliverOwnMacTargetNotice():Promise<void> {
    const deliver=async()=>{
      const own=this.sandboxProviders.all.find(p=>p.id==="ownmac"),notice=own?.ownMacTargetNotice?.();
      if(!notice || !this.hooks.tell)return;
      for(const threadId of this.store.orchestratorThreadIds().current) {
        const current=own?.ownMacTargetNotice?.();
        if(!current || current.id!==notice.id)return;
        if(current.deliveredTo.includes(threadId))continue;
        await this.hooks.tell(threadId,current.text);
        await own?.acknowledgeOwnMacTargetNotice?.(notice.id,threadId);
      }
    };
    const next=this.ownMacNoticeDelivery.then(deliver,deliver);
    this.ownMacNoticeDelivery=next.catch(()=>undefined);return next;
  }
  async maintainOwnMac() {
    const own=this.sandboxProviders.all.find(p=>p.id==="ownmac");if(!own)return;
    if(own.ownMacCleanup?.()?.failed && Date.now()-this.lastOwnMacCleanupCheck>=3600000){this.lastOwnMacCleanupCheck=Date.now();await this.checkOwnMacCleanup();}
    const state=await own.ownMacStatus?.();await this.deliverOwnMacTargetNotice();if(state?.code!=="available")return;
    for(const task of this.store.list({statuses:["failed"],limit:500})) {
      if(this.explicitMacRental(task))continue;
      const notice=ownMacTaskNotice(this.store,task);
      if(notice && (notice.offer || notice.offers!==undefined) && !notice.replacementId && notice.answer!=="failed" && notice.answer!=="queue" && task.turns===0 && !task.sandboxId && !task.hostId && !this.ownMacRestarts.has(task.id) && !this.ownMacAnswers.has(task.id)) {
        await this.restartOwnMacTask(task,undefined,"auto").catch(()=>undefined);
        break;
      }
    }
  }
  async checkOwnMacCleanup() {
    const own=this.sandboxProviders.all.find(p=>p.id==="ownmac");
    const result=await own?.checkOwnMacCleanup?.(async id=>{
      const task=this.store.sandboxTasks(id).find(task=>task.hostId!==null);
      if(!task?.hostId)return false;
      if(!this.hooks.chat)return false;
      const state=await this.hooks.chat.machineState(task.hostId).catch(()=>undefined);
      return state===null || state?.phase==="destroyed";
    });
    this.hooks.changed([]);return result;
  }

  private async keepMacLease(lease: MacLease, signal?: AbortSignal): Promise<void> {
    this.store.macLeases.keep(lease.id);
    if (lease.releaseAt) {
      const provider = this.sandboxProviders.get(lease.provider);
      if (!provider?.cancelLeaseRelease) throw new TaskError("Cannot keep a Mac scheduled for release.", "sandbox_unavailable");
      await provider.cancelLeaseRelease(lease.machineId, signal);
      this.store.macLeases.schedule(lease.id, null);
    }
  }

  /** Closing records a conclusive result before finishedAt changes can hide a
   * ship. An unavailable probe is temporary uncertainty, never a sticky keep. */
  private async macCloseOutcome(task: Task, signal?: AbortSignal, discarded = false, shipped = this.shippedSinceLastTurn(task)): Promise<MacWorkOutcome> {
    if (discarded) return "discarded";
    if (shipped) return "shipped";
    if (task.delivery !== "push" || task.role === "review" || task.turns === 0) return "clean";
    const count = await this.unshippedCommits(task, signal);
    return count === null ? "unknown" : count > 0 ? "unshipped" : "clean";
  }

  private async macLeaseWorkState(lease: MacLease): Promise<"resolved" | "unshipped" | "unknown"> {
    let unknown = false;
    for (const attached of this.store.macLeases.tasks(lease.id)) {
      const task = this.store.get(attached.taskId);
      if (!task) { unknown = true; continue; }
      const closed = task.status === "done" || task.status === "cancelled";
      let outcome = closed && attached.workTurns === task.turns ? attached.workOutcome : null;
      if (!outcome || outcome === "unknown") {
        outcome = await this.macCloseOutcome(task,this.hooks.lifecycle);
        if (closed) this.store.macLeases.resolveTask(lease.id,task.id,outcome,task.turns);
      }
      if (outcome === "unshipped") return "unshipped";
      if (outcome === "unknown") unknown = true;
    }
    return unknown ? "unknown" : "resolved";
  }

  private async macLeaseNotice(lease: MacLease, tasks: readonly Task[], now: number, kept: boolean | "unknown"): Promise<void> {
    if (lease.noticeText?.startsWith(CLEANUP_NOTICE_PREFIX)) return;
    const threads = [...new Set(tasks.map(t => t.orchestratorThreadId).filter((id): id is string => id !== null))];
    const pastMinimum = now >= Date.parse(lease.paidUntil);
    const pageNotice = !this.hooks.tell || tasks.length === 0 || tasks.some(task => task.orchestratorThreadId === null);
    const money = (amount: number) => new Intl.NumberFormat("en-US",{style:"currency",currency:lease.currency}).format(amount);
    const cost = money(this.store.macLeases.cost(lease,now));
    const rate = money(lease.hourPrice);
    const time = new Intl.DateTimeFormat("en-US",{hour:"2-digit",minute:"2-digit",hourCycle:"h23",timeZoneName:"short"}).format(new Date(lease.paidUntil));
    const billing = lease.billingIncrementSeconds === 3600 ? "hourly" : "per second";
    const text = kept === "unknown"
      ? `[boat] Mac unshipped work could not be checked; compute cost ${cost} so far; ${rate} / h after the minimum. Run \`bb boat sandbox resume ${lease.machineId}\` to check its work before hand-back.`
      : kept
      ? `[boat] Mac lease is kept; compute cost ${cost} so far; ${rate} / h billed ${billing} after the minimum. Automatic hand-back is off; delete it manually when its work is safe.`
      : `[boat] Mac lease's paid time ${pastMinimum ? "ended" : "ends"} at ${time}; after that it bills ${billing} while tasks ${tasks.map(t=>t.id).join(", ")} sit idle; compute cost ${cost} so far; close them to hand it back`;
    if (!this.store.macLeases.warn(lease.id,now,pastMinimum,pageNotice ? text : null)) { if(pageNotice && text!==lease.noticeText)this.hooks.changed([]); return; }
    this.hooks.changed([]);
    if (this.hooks.tell) for (const thread of threads) await this.hooks.tell(thread,text);
  }

  /** A failed enrollment must not log out a shared Mac's other tasks. */
  async cleanupFailedMachineBootstrap(sandboxId: string, cleanup: () => Promise<void>, taskId?: string): Promise<void> {
    if (taskId && this.store.latestEvent(taskId,"mac-recovery-approved")) return;
    const release = await this.withMacLock(async () => {
      const attachments = this.store.macLeases.held(sandboxId).flatMap(lease => this.store.macLeases.tasks(lease.id));
      const owner = taskId ? this.store.get(taskId) : null;
      // Only the failing start can be excluded. A running owner or an unknown
      // resume still needs its login, even if it is the machine's only task.
      const excluded = owner?.status === "starting" && (owner.sandboxId === sandboxId || attachments.some(attachment => attachment.taskId === owner.id)) ? owner.id : null;
      if (this.store.liveSandboxTasks(sandboxId).some(task => task.id !== excluded)) return null;
      // Missing task metadata is uncertain ownership, so leave cleanup to hand-back.
      if (attachments.some(attachment => {
        if (attachment.taskId === excluded) return false;
        const task = this.store.get(attachment.taskId);
        return !task || OPEN_STATUSES.includes(task.status);
      })) return null;
      if (this.macCleaning.has(sandboxId)) return null;
      this.macCleaning.add(sandboxId);
      const unclaim = this.claim(sandboxId);
      return () => { this.macCleaning.delete(sandboxId); unclaim(); };
    });
    if (!release) return;
    try { await cleanup(); } finally { release(); }
  }

  private async credentialCleanupNotice(lease: MacLease, now: number): Promise<void> {
    const delivered = this.store.macLeases.hasGithubDeliveryRecord(lease.id);
    if (delivered) this.store.macLeases.recordCredentialNotice(lease.id, tokenExposureNotice(lease.machineId), now);
    const rate = new Intl.NumberFormat("en-US", { style: "currency", currency: lease.currency }).format(lease.hourPrice);
    const parts = lease.machineId.split("_");
    const text = `${CLEANUP_NOTICE_PREFIX} Scaleway Mac ${lease.machineId} keeps billing at ${rate}/hour (the 24 h minimum still applies). Restore SSH access; the plugin will retry cleanup once SSH works. To delete manually: open https://console.scaleway.com → Apple silicon → ${parts[1] ?? "the recorded zone"} → server ${parts[2] ?? lease.machineId} → Delete after the minimum. ${delivered ? "Revoke or rotate the GitHub token in GitHub because it may still be on this Mac." : "Local logins need checking: inspect local GitHub and agent logins, including macOS Keychain. This warning clears after verified cleanup."} Ask the owner to review the Cloud agents page and decide how to recover this Mac.`;
    const changed = lease.noticeText !== text;
    const notify = this.store.macLeases.warn(lease.id, now, true, text, changed);
    if (changed || notify) this.hooks.changed([]);
    if (!notify) return;
    const tasks = new Map([...this.store.sandboxTasks(lease.machineId), ...this.store.macLeases.tasks(lease.id).flatMap(item => { const task = this.store.get(item.taskId); return task ? [task] : []; })].map(task => [task.id, task]));
    for (const task of tasks.values()) this.store.addEvent(task.id, "credential-cleanup", text);
    const threads = [...new Set([...tasks.values()].map(task => task.orchestratorThreadId).filter((id): id is string => id !== null))];
    if (this.hooks.tell) for (const thread of threads) await this.hooks.tell(thread, text).catch(() => undefined);
  }

  /** Clock-dependent reminders must refresh even with no remaining leases. */
  refreshCredentialNotices(now = Date.now()): void {
    const snapshot = JSON.stringify(this.store.macLeases.credentialNotices(now));
    if (snapshot !== this.credentialNoticeSnapshot) {
      this.credentialNoticeSnapshot = snapshot;
      this.hooks.changed([]);
    }
  }

  /** Provider-neutral minimum/rate policy. No local extension of paid time. */
  async processMacLeases(now = Date.now()): Promise<void> {
    if (!this.store.macLeases.held().length) return;
    const settings = await this.settings();
    await this.withMacLock(async () => {
      const providers = new Set(this.store.macLeases.held().map(lease => lease.provider));
      for (const providerId of providers) {
        const provider = this.sandboxProviders.get(providerId);
        if (!provider) continue;
        const machines = await provider.list({ all: true, signal: this.hooks.lifecycle });
        if (provider.id !== "instabox") this.store.macLeases.reconcile(provider.id, new Set(machines.map(m => m.id)), now);
        else for (const lease of this.store.macLeases.held().filter(l=>l.provider===provider.id)) {
          // findInfo confirms absence without failing the whole maintenance
          // pass. The provider records its authoritative end; other errors
          // still propagate and never imply that a paid machine disappeared.
          await provider.findInfo(lease.machineId,this.hooks.lifecycle);
        }
        for (const lease of this.store.macLeases.held().filter(lease => lease.provider === provider.id)) {
          try {
            // Refresh active held leases too, before a long-running chat hits expiry.
            if (provider.refreshGithubLogin) {
              for (const task of this.store.liveSandboxTasks(lease.machineId).filter(task => task.repo !== null || task.extraRepos.length > 0)) {
                try { await this.assertGithubLogin(task, { signal: this.hooks.lifecycle }); }
                catch (error) {
                  const warning = errorText(error);
                  if (this.store.latestEvent(task.id, "github-refresh-failed")?.text !== warning) {
                    this.store.addEvent(task.id, "github-refresh-failed", warning);
                    this.hooks.log.warn(`GitHub credentials for task ${task.id}: ${warning}`);
                  }
                }
              }
            }
            const minimumEnd = Date.parse(lease.paidUntil);
            if (now < minimumEnd-(settings.macHandBackMarginMinutes ?? 30)*60_000) continue;
            const open = this.store.liveSandboxTasks(lease.machineId);
            const attached = () => this.store.macLeases.tasks(lease.id).flatMap(t => { const task=this.store.get(t.taskId); return task ? [task] : []; });
            const work = !lease.kept && !open.length ? await this.macLeaseWorkState(lease) : "resolved";
            if (work === "unknown") {
              if (lease.releaseAt) {
                if (!provider.cancelLeaseRelease) continue;
                await provider.cancelLeaseRelease(lease.machineId,this.hooks.lifecycle);
                this.store.macLeases.schedule(lease.id,null);
              }
              if (now >= minimumEnd) await this.macLeaseNotice(lease,attached(),now,"unknown");
              continue;
            }
            if (work === "unshipped" || lease.kept) {
              await this.keepMacLease(lease, this.hooks.lifecycle);
              if (now >= minimumEnd) await this.macLeaseNotice(lease,attached(),now,true);
              continue;
            }
            if (open.length) {
              const threshold = (settings.macIdleNoticeMinutes ?? 60)*60_000;
              if (open.every(t => t.status !== "running" && t.status !== "starting" && now-Date.parse(t.updatedAt) >= threshold) && !(await this.sandboxWorkRuns(lease.machineId))) {
                await this.macLeaseNotice(lease,open,now,false);
              } else { if(!lease.noticeText?.startsWith(CLEANUP_NOTICE_PREFIX) && this.store.macLeases.clearNotice(lease.id))this.hooks.changed([]); }
              continue; // All open tasks, including failed/unpushed work, are protected.
            }
            { if(!lease.noticeText?.startsWith(CLEANUP_NOTICE_PREFIX) && this.store.macLeases.clearNotice(lease.id))this.hooks.changed([]); }
            if (this.holdsSandbox(lease.machineId) || await this.machineBusy(this.store.sandboxTasks(lease.machineId))) continue;
            const current = await provider.findInfo(lease.machineId, this.hooks.lifecycle);
            if (await this.machineBusy(this.store.sandboxTasks(lease.machineId))) continue;
            const checked = await this.macLeaseWorkState(lease);
            if (checked === "unshipped") { await this.keepMacLease(lease,this.hooks.lifecycle); continue; }
            if (checked === "unknown") {
              if (lease.releaseAt && provider.cancelLeaseRelease) {
                await provider.cancelLeaseRelease(lease.machineId,this.hooks.lifecycle);
                this.store.macLeases.schedule(lease.id,null);
              }
              continue;
            }
            const latest = this.store.macLeases.held(lease.machineId).find(l => l.id === lease.id);
            // Re-read after I/O. Nothing awaits between this guard and release.
            if (this.store.liveSandboxTasks(lease.machineId).length || this.holdsSandbox(lease.machineId) || !latest || latest.kept) continue;
            if (now < minimumEnd) {
              // Keep the paid Mac available until the boundary. A provider without
              // scheduling is released on the first pass after its minimum.
              if (latest.releaseAt || !provider.scheduleLeaseRelease || !provider.cancelLeaseRelease) continue;
              await provider.scheduleLeaseRelease(lease.machineId, lease.paidUntil, this.hooks.lifecycle);
              this.store.macLeases.schedule(lease.id, current?.scheduledReleaseAt ?? lease.paidUntil);
            } else {
              await provider.delete(lease.machineId, this.hooks.lifecycle, { leaseEndReason: "handed back", leaseEndAt: now });
              this.store.macLeases.end(lease.id, "handed back", now);
              this.store.expirePreviewsForSandbox(lease.machineId);
            }
            this.store.macLeases.clearNotice(lease.id);
            this.hooks.changed([]);
          } catch (error) {
            if (lease.provider === "scaleway" && ["credential_cleanup_failed", "key_missing"].includes((error as { code?: string }).code ?? "")) await this.credentialCleanupNotice(lease, now);
            this.hooks.log.warn(`Mac lease ${lease.machineId} maintenance failed: ${errorText(error)}`);
          }
        }
      }
    });
  }

  private async pickSandbox(
    input: StartTaskInput,
    parent: Task | null,
    settings: BoatSettings,
    signal?: AbortSignal,
  ): Promise<string | null> {
    const choice = (input.sandbox ?? "").trim();
    if (choice !== "" && choice !== "new" && choice !== "same" && choice !== "auto") return choice;
    if (choice === "new") return null;
    if (choice === "same") {
      if (parent?.sandboxId == null) {
        throw new TaskError("--sandbox same needs a parent task with a sandbox.", "invalid_task");
      }
      return parent.sandboxId;
    }
    // Reviews default to the reviewSandbox setting; "auto" prefers a fresh
    // sandbox and falls back to the implementer's running one when no slot
    // is free.
    if (input.role === "review" && parent?.sandboxId) {
      const mode = choice === "auto" ? "auto" : settings.reviewSandbox;
      if (mode === "same") return parent.sandboxId;
      // Not into a sandbox whose own work still runs (the implementer mid-turn): a new one, made room for or refused in plain words.
      if (mode === "auto" && !(await this.sandboxWorkRuns(parent.sandboxId))) {
        // The room on the parent's provider, where a new sandbox for the review would go.
        const { free, active } = await this.capacity(signal, undefined, this.sandboxProvider(parent));
        if (free !== null && free <= 0 && active.some((sandbox) => sandbox.id === parent.sandboxId)) {
          return parent.sandboxId;
        }
      }
    }
    return null;
  }

  async followup(idOrPrefix: string, message: string, options: Parameters<BoatService["sendFollowup"]>[2] = {}): Promise<Task> {
    // Entered before the task is read: a follow-up right after a move sees the chat.
    const leave = this.enterFollowup(this.mustGet(idOrPrefix).id);
    try {
      return await this.sendFollowup(idOrPrefix, message, options);
    } finally {
      leave();
    }
  }

  /** Follow-ups and a move to a chat exclude each other; follow-ups don't exclude each other. */
  private enterFollowup(taskId: string): () => void {
    if (this.moves.has(taskId)) {
      throw new TaskError(`Task ${taskId} is moving to a task chat.`, "task_busy", "Send it once the chat is open (in about a minute); it goes there.");
    }
    this.sending.set(taskId, (this.sending.get(taskId) ?? 0) + 1);
    let left = false;
    return () => {
      if (left) return;
      left = true;
      const count = (this.sending.get(taskId) ?? 1) - 1;
      if (count <= 0) this.sending.delete(taskId);
      else this.sending.set(taskId, count);
    };
  }

  /** bb suspended this worker machine (the watchdog brought bb's record in line): the idle stop leaves it. */
  noteSuspended(hostId: string): void {
    this.suspendedHosts.add(hostId);
    this.backgroundSince.delete(hostId);
  }

  /** bb has this worker machine up again (the watchdog resumed it, or sees it connected): the idle stop watches it again. */
  noteResumed(hostId: string): void {
    this.suspendedHosts.delete(hostId);
    this.backgroundSince.delete(hostId);
  }

  /** A move to a task chat is running for this task. */
  isMovingToChat(taskId: string): boolean {
    return this.moves.has(taskId);
  }

  /** A move to a task chat holds this sandbox (the machine keeper leaves it alone). */
  isMovingSandbox(sandboxId: string): boolean {
    return [...this.moves.values()].some((move) => move.sandboxId === sandboxId);
  }

  /** A dispatch, ship or wake holds this sandbox right now (the machine keeper doesn't suspend it). */
  holdsSandbox(sandboxId: string): boolean {
    // A dispatch, ship or wake; a move to a task chat; a move to another size.
    return this.claims.has(sandboxId) || this.isMovingSandbox(sandboxId) || this.sizes.isResizing(sandboxId);
  }

  private assertNotMoving(taskId: string): void {
    if (this.moves.has(taskId)) throw new TaskError(`Task ${taskId} is moving to a task chat.`, "task_busy", "Try again once the chat is open (in about a minute).");
  }

  private async sendFollowup(
    idOrPrefix: string,
    message: string,
    options: {
      steer?: boolean;
      provider?: Provider | null;
      model?: string | null;
      /** Change tier for this and later turns (escalate or step down). */
      tier?: Tier | null;
      effort?: string | null;
      reason?: string | null;
      userApproved?: boolean;
      /** Only ask for uploads: same agent and model, and the task keeps its review and ready state. */
      evidenceOnly?: boolean;
      /** Only run the checks, send nothing (a move to another size checks its follow-up first; sizes). */
      dryRun?: boolean;
      signal?: AbortSignal;
    } = {},
  ): Promise<Task> {
    const settings = await this.settings();
    // A chat that just finished may not be recorded yet.
    const task = await this.refreshChatTask(idOrPrefix);
    if (message.trim() === "") throw new TaskError("The follow-up message is empty.", "invalid_task");
    this.sizes.assertCanFollowup(task); // sizes
    if (options.evidenceOnly) return this.evidenceFollowup(task, message, options);
    if (task.status === "starting") {
      throw new TaskError(
        `Task ${task.id} is still being dispatched.`,
        "task_starting",
        "Wait for its [boat] message (or `bb boat task show`) before sending a follow-up; do not start a duplicate task.",
      );
    }
    if (task.status === "done" || task.status === "cancelled") {
      throw new TaskError(`Task ${task.id} is ${task.status}.`, "task_closed", "Start a new task, or reopen work with a new brief.");
    }
    const isChat = task.runner === "chat";
    if (isChat ? task.threadId === null : task.sandboxId === null || task.conversationId === null || task.promptId === null) {
      throw new TaskError(`Task ${task.id} never reached its agent; start a new task instead.`, "task_not_dispatched");
    }
    if (isChat && this.hooks.chat === undefined) {
      throw new TaskError(`Task ${task.id} is a bb chat; open it to continue.`, "chat_unavailable");
    }
    if (task.status === "running") {
      if (options.steer !== true) {
        throw new TaskError(
          `Task ${task.id} is still running.`,
          "task_running",
          "Wait for it to finish, or pass --steer to redirect the running turn.",
        );
      }
      // A steer only redirects the running turn; it can't switch model or agent.
      const changes = [
        options.tier ? "model preset" : null,
        options.effort?.trim() ? "effort" : null,
        options.model?.trim() ? "model" : null,
        options.provider && options.provider !== task.provider ? "agent" : null,
      ].filter((change): change is string => change !== null);
      if (changes.length > 0) {
        throw new TaskError(
          `A steer only redirects the running turn of ${task.id}; it can't change ${changes.join(", ")}.`,
          "steer_cannot_change",
          "Steer without those options, or wait for the turn to finish (or interrupt it) and send a follow-up with the new model preset or agent.",
        );
      }
      await this.assertScopedClaudeCurrent(task, options.signal);
      if (isChat) await this.hooks.chat!.send(task.threadId!, message, { steer: true });
      else await this.sandboxProvider(task).steer(task.sandboxId!, task.conversationId!, message, options.signal);
      this.store.addEvent(task.id, "steered", clip(message, 2000));
      this.hooks.changed([task.id]);
      return this.store.get(task.id) ?? task;
    }
    // Pushing a branch or posting on a PR needs the sandbox's GitHub login.
    const needsGithub = task.delivery === "pr" && task.repo !== null;
    // A worker chat's machine is woken by the follow-up anyway: wake it now to check its login.
    if (needsGithub && options.dryRun !== true) await this.assertGithubLogin(task, { signal: options.signal, resume: task.runner === "chat" });
    // With one agent (Coding agents), the follow-up runs on it, with a note.
    const only = onlyAgent(settings.agents);
    // An agent at its switch point hands the follow-up to the other one (when
    // that one has room), unless an agent was asked for (by name, a model,
    // or an effort level only it has).
    const namesAgent =
      options.provider != null || (options.model?.trim() ?? "") !== "" || effortAgent(options.effort?.trim() || null) !== null;
    const scopedClaude = task.claudePaidContinuation === true && task.claudePaidContinuationRevoked !== true && task.provider === "claude" && task.role !== "review";
    if (scopedClaude && (options.provider === "codex" || modelAgent(options.model?.trim() || null) === "codex" || effortAgent(options.effort?.trim() || null) === "codex" || only === "codex" || settings.notConnectedAgents.includes("claude"))) {
      throw new TaskError("This task has Claude-only continuation permission. Reconnect Claude, or revoke that permission before changing agents.", "claude_continuation_provider");
    }
    if (scopedClaude && governingProject(this.hooks.projects?.() ?? [], task.boatProject, task.repo)?.neverPaidClaude) {
      throw new TaskError("This project does not permit paid Claude continuation. Revoke the task permission or change the project policy before continuing.", "claude_continuation_unavailable");
    }
    if (task.designClaudePreference && (options.provider === "codex" || modelAgent(options.model?.trim() || null) === "codex" || effortAgent(options.effort?.trim() || null) === "codex" || only === "codex" || settings.notConnectedAgents.includes("claude"))) {
      throw new TaskError("This design task prefers Claude. Return it to normal routing before changing agents.", "design_claude_preference");
    }
    const revokedPinned = task.provider === "claude" && task.claudePaidContinuationRevoked === true && task.claudeNormalRouting !== true;
    if (revokedPinned && options.provider !== "codex" && (only === "codex" || settings.notConnectedAgents.includes("claude"))) {
      throw new TaskError("This task stays on Claude after payment revocation. Reconnect Claude, return to normal routing, or explicitly choose another agent.", "claude_continuation_provider");
    }
    const claudePinned = this.claudeRoutingPinned(task);
    const roomy = namesAgent || claudePinned ? null : await this.agentWithRoomFor(task, settings);
    const wanted = options.provider ?? roomy?.provider ?? task.provider;
    const provider = only ?? wanted;
    const agentNote =
      only !== null && wanted !== only
        ? `Only ${AGENT_NAME[only]} is set up (Coding agents), so ${AGENT_NAME[only]} continues instead of ${AGENT_NAME[wanted]}`
        : null;
    // A model or effort level for the missing agent doesn't apply.
    const askedModel = options.model?.trim() || "";
    const modelOption = only !== null && askedModel !== "" && (modelAgent(askedModel) ?? options.provider ?? only) !== only ? "" : askedModel;
    const effortOption = agentNote === null || (effortAgent(options.effort?.trim() || null) ?? provider) === provider ? options.effort?.trim() || "" : "";
    const previousTier = isTier(task.tier) ? task.tier : null;
    const tier = options.tier ?? previousTier;
    // Same agent and tier: keep what the task ran with. A new agent or tier
    // takes that tier's model and effort; without a tier, the old rules.
    const unchanged = provider === task.provider && tier === previousTier;
    const choice = tier === null ? null : choiceFor(settings.modelTiers, tier, provider);
    const model = agentModel(
      task.runner,
      provider,
      modelOption ||
        (unchanged ? task.model : (choice?.model ?? (provider === task.provider ? task.model : defaultModelFor(provider, settings)))),
    );
    // An effort level is model-specific: without a tier, keep it only on the same agent.
    const reasoningEffort = agentEffort(
      task.runner,
      provider,
      effortOption ||
        (unchanged ? task.reasoningEffort : (choice?.effort ?? (provider === task.provider ? task.reasoningEffort : null))),
    );
    // A task already running approved Frontier·max keeps that approval while
    // it continues unchanged; raising a task to it needs a new OK.
    const keepsApproval =
      model === task.model &&
      reasoningEffort === task.reasoningEffort &&
      this.store.latestEvent(task.id, "approval") !== null;
    assertFrontierAllowed(settings.modelTiers, tier, model, reasoningEffort, options.userApproved === true || keepsApproval);
    if (options.dryRun === true) return task;
    await this.assertScopedClaudeCurrent(task, options.signal);
    if ((settings.relay.paidClaudeFallback || task.designClaudePreference || revokedPinned) && !scopedClaude) {
      const admission = revokedPinned
        ? { ...settings, avoidExtraUsage: true, relay: { ...settings.relay, paidClaudeFallback: false } }
        : task.designClaudePreference ? { ...settings, avoidExtraUsage: true } : settings;
      await this.assertSubscriptionRoom(provider, { settings: admission, signal: options.signal, runner: task.runner, projectId: task.boatProject, repo: task.repo });
    }
    const newlyApproved =
      options.userApproved === true && !keepsApproval && needsFrontierApproval(settings.modelTiers, tier, model, reasoningEffort);
    const reason = options.reason?.trim()
      ? clip(options.reason.trim().replace(/\s+/g, " "), 300)
      : tier === previousTier
        ? task.reason
        : null;
    const enteringDeep = tier === "deep" && (previousTier !== "deep" || provider !== task.provider);
    if (isChat) {
      const updated = await this.followupChat(task, message, {
        provider,
        model,
        reasoningEffort,
        tier,
        reason,
        enteringDeep,
        // bb keeps the chat's own model unless this turn changes it.
        changesModel: !unchanged || Boolean(modelOption) || Boolean(effortOption),
      });
      if (newlyApproved) this.store.addEvent(task.id, "approval", "Frontier at max effort, approved by the user (follow-up)");
      if (agentNote !== null) this.store.addEvent(task.id, "agent", agentNote);
      if (roomy !== null && provider === roomy.provider) this.store.addEvent(task.id, "agent", roomy.note);
      if (!unchanged || modelOption || effortOption) {
        this.store.addEvent(
          task.id,
          "model",
          `${provider === task.provider ? "" : `${task.provider} → ${provider} · `}${modelLine(tier, model, reasoningEffort, reason)}`,
        );
      }
      this.store.addEvent(task.id, provider === task.provider ? "followup" : "followup-switch", clip(provider === task.provider ? message : `(${task.provider} → ${provider}) ${message}`, 2000));
      this.hooks.changed([task.id]);
      return updated;
    }
    const release = this.claim(task.sandboxId!);
    try {
      this.sizes.assertCanFollowup(task); // sizes
      await this.ensureRunning(task.sandboxId!, options.signal);
      // Now that the sandbox is up, its login can be asked directly.
      if (needsGithub) await this.assertGithubLogin(task, { signal: options.signal });
      const note = await this.resumeNoteFor(task.id);
      await this.assertScopedClaudeCurrent(task, options.signal);
      const dispatch = await this.sandboxProvider(task).prompt({
        sandboxId: task.sandboxId!,
        conversationId: task.conversationId!,
        // A new agent on a Deep task gets the working mode for its own tools.
        prompt: this.withNote(
          note,
          composeFollowupPrompt(task.role, [message, this.claudeConsentInstructions(task)].filter(Boolean).join("\n\n"), {
            enteringDeep,
            provider,
            evidence: this.hasEvidence(task.id),
            delivery: task.delivery,
            sandboxNote: this.sizes.followupNote(task),
          }),
        ),
        provider,
        model,
        reasoningEffort,
        signal: options.signal,
      });
      const updated = this.store.transition(
        task.id,
        ["idle", "failed"],
        {
          status: "running",
          promptId: dispatch.promptId,
          provider,
          model: dispatch.model ?? model,
          reasoningEffort,
          tier,
          reason,
          turns: task.turns + 1,
          error: null,
          finishedAt: null,
          notifiedAt: null,
          readyAt: null,
          readyNote: null,
        },
        // A move to a chat (or another turn) that landed meanwhile wins.
        { promptId: task.promptId },
      );
      if (updated === null) {
        await this.sandboxProvider(task).interrupt(task.sandboxId!, task.conversationId!).catch(() => undefined);
        throw new TaskError(`Task ${task.id} changed while the follow-up was being sent.`, "task_changed");
      }
      this.sizes.noteSent(task.id); // sizes
      this.noteSent(task.id, note);
      if (newlyApproved) this.store.addEvent(task.id, "approval", "Frontier at max effort, approved by the user (follow-up)");
      this.markChangedSinceReview(task);
      if (agentNote !== null) this.store.addEvent(task.id, "agent", agentNote);
      if (roomy !== null && provider === roomy.provider) this.store.addEvent(task.id, "agent", roomy.note);
      if (!unchanged || modelOption || effortOption) {
        this.store.addEvent(
          task.id,
          "model",
          `${provider === task.provider ? "" : `${task.provider} → ${provider} · `}${modelLine(tier, dispatch.model ?? model, reasoningEffort, reason)}`,
        );
      }
      this.store.addEvent(task.id, provider === task.provider ? "followup" : "followup-switch", clip(provider === task.provider ? message : `(${task.provider} → ${provider}) ${message}`, 2000));
      this.hooks.changed([task.id]);
      return updated;
    } finally {
      release();
    }
  }

  /**
   * The other agent, when the task's agent is at its switch point (the relay's
   * readings) and the other one has room: null otherwise. Only with both
   * agents and switching on limits on (autoFailover).
   */
  private async agentWithRoomFor(task: Task, settings: BoatSettings): Promise<{ provider: Provider; note: string } | null> {
    if (!settings.autoFailover || onlyAgent(settings.agents) !== null || this.hooks.quotas === undefined) return null;
    const other = otherAgent(task.provider);
    if (settings.notConnectedAgents.includes(other)) return null;
    const quotas = await this.hooks.quotas.read().catch(() => null);
    const own = quotas?.get(task.provider);
    if (quotas == null || own !== undefined && own.usedPercent < settings.relay.switchAtPercent) return null;
    if (agentForWork(task.provider, quotas, settings.relay, settings.agents) !== other) return null;
    return {
      provider: other,
      note: `${this.limitStatus(task.provider, quotas)}; continued with ${AGENT_NAME[other]}`,
    };
  }

  /**
   * "Upload your screenshots": a turn that changes no code, so the task keeps
   * its ready mark and its review stays current.
   */
  private async evidenceFollowup(
    task: Task,
    message: string,
    options: { steer?: boolean; provider?: Provider | null; model?: string | null; tier?: Tier | null; effort?: string | null; signal?: AbortSignal },
  ): Promise<Task> {
    if (task.status === "done" || task.status === "cancelled") throw new TaskError(`Task ${task.id} is ${task.status}.`, "task_closed");
    if (task.status !== "idle" && task.status !== "failed") {
      throw new TaskError(`Task ${task.id} is ${task.status}.`, "task_running", "Ask for the uploads once its turn has finished.");
    }
    if ((options.provider && options.provider !== task.provider) || options.tier || options.model?.trim() || options.effort?.trim() || options.steer) {
      throw new TaskError("An evidence-only follow-up keeps the task's agent, model and model preset.", "invalid_value", "Send it without those options.");
    }
    if (!this.hasEvidence(task.id)) {
      throw new TaskError(
        `Task ${task.id}'s sandbox has no evidence-upload.`,
        "evidence_unavailable",
        "It started before uploads were set up, or uploads are off (Settings → Plugins → Harbormaster → Setup → Screenshots and recordings).",
      );
    }
    const isChat = task.runner === "chat";
    if (isChat ? task.threadId === null || this.hooks.chat === undefined : task.sandboxId === null || task.conversationId === null) {
      throw new TaskError(`Task ${task.id} never reached its agent.`, "task_not_dispatched");
    }
    const running = { status: "running" as const, turns: task.turns + 1, error: null, finishedAt: null, notifiedAt: null };
    if (isChat) {
      const marker = chatTurnMarker();
      this.sizes.assertCanFollowup(task); // sizes
      const claimed = this.store.transition(task.id, ["idle", "failed"], { ...running, promptId: marker });
      if (claimed === null) throw new TaskError(`Task ${task.id} changed while the follow-up was being sent.`, "task_changed");
      if (task.hostId !== null) this.suspendedHosts.delete(task.hostId);
      try {
        const note = await this.resumeNoteFor(task.id);
        await this.assertScopedClaudeCurrent(task, options.signal);
        await this.hooks.chat!.send(task.threadId!, this.withNote(note, composeEvidencePrompt(task.role, message, "chat")), { steer: false });
        this.noteSent(task.id, note);
      } catch (error) {
        this.store.transition(
          task.id,
          ["running"],
          { status: task.status, promptId: task.promptId, turns: task.turns, error: task.error, finishedAt: task.finishedAt, notifiedAt: task.notifiedAt },
          { promptId: marker },
        );
        throw error;
      }
      this.store.addEvent(task.id, "followup", clip(`(evidence only) ${message}`, 2000));
      this.hooks.changed([task.id]);
      return claimed;
    }
    const release = this.claim(task.sandboxId!);
    try {
      this.sizes.assertCanFollowup(task); // sizes
      await this.ensureRunning(task.sandboxId!, options.signal);
      const note = await this.resumeNoteFor(task.id);
      await this.assertScopedClaudeCurrent(task, options.signal);
      const dispatch = await this.sandboxProvider(task).prompt({
        sandboxId: task.sandboxId!,
        conversationId: task.conversationId!,
        prompt: this.withNote(note, composeEvidencePrompt(task.role, message, "boat")),
        provider: task.provider,
        model: task.model,
        reasoningEffort: task.reasoningEffort,
        signal: options.signal,
      });
      const updated = this.store.transition(task.id, ["idle", "failed"], { ...running, promptId: dispatch.promptId });
      if (updated === null) {
        await this.sandboxProvider(task).interrupt(task.sandboxId!, task.conversationId!).catch(() => undefined);
        throw new TaskError(`Task ${task.id} changed while the follow-up was being sent.`, "task_changed");
      }
      this.noteSent(task.id, note);
      this.store.addEvent(task.id, "followup", clip(`(evidence only) ${message}`, 2000));
      this.hooks.changed([task.id]);
      return updated;
    } finally {
      release();
    }
  }

  /** The note for the worker's next prompt after a stop that cut off its background work (null: none). */
  private async resumeNoteFor(taskId: string): Promise<string | null> {
    return (await this.hooks.resumeNote?.peek(taskId).catch(() => null)) ?? null;
  }

  /** The prompt with the note first. */
  private withNote(note: string | null, prompt: string): string {
    return note === null ? prompt : `${note}\n\n${prompt}`;
  }

  /** The note went out: the next prompt goes without it. */
  private noteSent(taskId: string, note: string | null): void {
    if (note !== null) void this.hooks.resumeNote?.sent(taskId).catch(() => undefined);
  }

  /** A follow-up in the worker's chat; another agent means a new chat in the same workspace. */
  private async followupChat(
    task: Task,
    message: string,
    next: {
      provider: Provider;
      model: string | null;
      reasoningEffort: string | null;
      tier: Tier | null;
      reason: string | null;
      enteringDeep: boolean;
      changesModel: boolean;
    },
  ): Promise<Task> {
    const chat = this.hooks.chat!;
    // Claim the turn first, so the monitor treats what follows as this turn.
    const marker = chatTurnMarker();
    this.sizes.assertCanFollowup(task); // sizes
    const claimed = this.store.transition(task.id, ["idle", "failed"], {
      status: "running",
      promptId: marker,
      provider: next.provider,
      model: next.model,
      reasoningEffort: next.reasoningEffort,
      tier: next.tier,
      reason: next.reason,
      turns: task.turns + 1,
      error: null,
      finishedAt: null,
      notifiedAt: null,
      readyAt: null,
      readyNote: null,
    });
    if (claimed === null) throw new TaskError(`Task ${task.id} changed while the follow-up was being sent.`, "task_changed");
    if (task.hostId !== null) this.suspendedHosts.delete(task.hostId);
    const heldBefore = approvalOnHold(this.store, task.id);
    this.markChangedSinceReview(task);
    try {
      if (next.provider !== task.provider) {
        const threadId = await this.openHandoverChat(task, { ...next, why: "switch", message });
        // The handover names the sandbox's size (sizes).
        this.sizes.noteSent(task.id);
        await chat.stop(task.threadId!).catch(() => undefined);
        return this.store.update(task.id, { threadId }) ?? claimed;
      }
      const note = await this.resumeNoteFor(task.id);
      await this.assertScopedClaudeCurrent(task);
      await chat.send(
        task.threadId!,
        this.withNote(
          note,
          composeFollowupPrompt(task.role, [message, this.claudeConsentInstructions(task)].filter(Boolean).join("\n\n"), {
            enteringDeep: next.enteringDeep,
            provider: next.provider,
            runner: "chat",
            effort: next.reasoningEffort,
            evidence: this.hasEvidence(task.id),
            delivery: task.delivery,
            sandboxNote: this.sizes.followupNote(task),
          }),
        ),
        { steer: false, ...(next.changesModel ? { model: next.model, effort: next.reasoningEffort } : {}) },
      );
      this.sizes.noteSent(task.id); // sizes
      this.noteSent(task.id, note);
      return claimed;
    } catch (error) {
      // Nothing was sent: put the task back as it was (and its approval, if this follow-up held it).
      const back = this.store.transition(
        task.id,
        ["running"],
        {
          status: task.status,
          promptId: task.promptId,
          provider: task.provider,
          model: task.model,
          reasoningEffort: task.reasoningEffort,
          tier: task.tier,
          reason: task.reason,
          turns: task.turns,
          error: task.error,
          finishedAt: task.finishedAt,
          notifiedAt: task.notifiedAt,
          readyAt: task.readyAt,
          readyNote: task.readyNote,
        },
        { promptId: marker },
      );
      if (back !== null && !heldBefore) this.releaseApprovalHold(task);
      throw error;
    }
  }

  /** The task's current turn is the plugin's automatic retry after a steer. */
  private isAutoRetryTurn(task: Task): boolean {
    if (task.status !== "running" || task.promptId === null) return false;
    const record = parseAutoRetryRecord(this.store.latestEvent(task.id, AUTO_RETRY_RECORD)?.text);
    return record !== null && !record.dropped && record.promptId === task.promptId;
  }

  /** The plugin sent an interrupt (boat_interrupt, the page) since the task's current turn began. */
  private interruptRequestedSince(task: Task): boolean {
    const interrupt = this.store.latestEvent(task.id, INTERRUPT_REQUESTED_EVENT);
    if (interrupt === null) return false;
    return Date.parse(interrupt.at) >= (chatSentAt(task) ?? Date.parse(task.createdAt));
  }

  /**
   * The chat's failed turn from bb's event log (undefined: unreadable). bb
   * may report a failure before its turn/completed is in the log, so a log
   * without the failure is read again, a few times a moment apart.
   */
  private async failedChatTurn(threadId: string): Promise<FailedTurn | null | undefined> {
    try {
      return await readFailedTurnSettled(() => this.hooks.chat!.turnEvents(threadId), {
        rereads: this.hooks.steerRetryTiming?.rereads ?? 2,
        rereadMs: this.hooks.steerRetryTiming?.rereadMs ?? 1_500,
        signal: this.hooks.lifecycle,
      });
    } catch (error) {
      this.hooks.log.warn(`steer retry: events ${threadId}: ${errorText(error)}`);
      return undefined;
    }
  }

  /**
   * A task chat's turn failed: retry it once when the provider answered Bad
   * Request right after the turn took a steer (src/steer-retry.ts). The retry
   * is a follow-up that restates the steer; the task stays running, so the
   * orchestrator hears of the turn only when the retry ends.
   *
   * retried: sent, the task runs the retry. wait: the retry was just sent and
   * the chat still shows the failure it retries, the chat moved on to a new
   * turn, or the task changed under this check. tried: the failure is the
   * retry's own, or its turn was retried before. unsent: the send failed.
   * no: not this case.
   */
  private async retryAfterSteer(task: Task, now: number): Promise<"retried" | "wait" | "tried" | "unsent" | "no"> {
    const chat = this.hooks.chat!;
    if (task.status !== "running" || task.threadId === null || task.claudePaidContinuationRevoked === true) return "no";
    const turn = await this.failedChatTurn(task.threadId);
    if (turn === undefined || turn === null) return "no";
    const record = parseAutoRetryRecord(this.store.latestEvent(task.id, AUTO_RETRY_RECORD)?.text);
    if (record !== null && !record.dropped && record.promptId === task.promptId) {
      // The retry's follow-up went out; the chat may still show the failure it retries.
      const sentAt = chatSentAt(task);
      if (record.failed === turn.key && sentAt !== null && now - sentAt < 60_000) return "wait";
      return "tried";
    }
    // Retried before ("tried"), or skipped before because the chat had moved on (no retry, nothing to say).
    if (record !== null && record.failed === turn.key) return record.dropped ? "no" : "tried";
    if (!retriesAfterSteer(turn) || this.interruptRequestedSince(task)) return "no";
    // Only on a sandbox that's up: bb would otherwise resume it for the retry.
    if (task.hostId === null) return "no";
    const machine = await chat.machineState(task.hostId).catch(() => null);
    if (machine === null || machine.phase !== "active" || !machine.connected) return "no";
    // Consent reads can overlap newer turns and failures. Finish them before
    // the final chat/event validation; claim and send below have no other await.
    try { await this.assertScopedClaudeCurrent(task); } catch { return "no"; }
    // Send now or never: look again right before the send, and skip for good if anything came in.
    const state = await chat.state(task.threadId).catch(() => null);
    if (state === null || state.archived) return "wait";
    if (state.providerId != null && state.providerId !== CHAT_PROVIDER[task.provider]) {
      this.skipRetry(task, turn.key, "the chat provider changed");
      return "no";
    }
    if ((state.status !== "idle" && state.status !== "error") || state.queued > 0 || state.backgroundAgents > 0 || (state.workflows ?? 0) > 0) {
      // Something else keeps the chat going (a turn, a queued message): the task follows that.
      this.skipRetry(task, turn.key, "the chat was busy");
      return "wait";
    }
    let again: FailedTurn | null;
    try {
      again = readFailedTurn(await chat.turnEvents(task.threadId));
    } catch (error) {
      this.hooks.log.warn(`steer retry: events ${task.threadId}: ${errorText(error)}`);
      return "no";
    }
    if (again === null || again.key !== turn.key || !retriesAfterSteer(again)) {
      this.skipRetry(task, turn.key, "the chat moved on");
      return "no";
    }
    // Final local decision after every asynchronous read: consent, provider and
    // project policy can change during the chat reads too. Keep this snapshot,
    // the claim and the send invocation synchronous with the event validation.
    const current = this.store.get(task.id);
    if (current === null || current.status !== "running" || current.promptId !== task.promptId || current.threadId !== task.threadId ||
      current.provider !== task.provider || current.role !== task.role || current.repo !== task.repo ||
      current.boatProject !== task.boatProject || current.projectId !== task.projectId) return "wait";
    if (this.interruptRequestedSince(current) || current.claudePaidContinuationRevoked === true ||
      (current.claudePaidContinuation === true) !== (task.claudePaidContinuation === true)) return "no";
    // Also governs global-policy retries. A retry cannot choose its upstream
    // billing bucket, so the current project opt-out vetoes automatic Claude.
    if (current.provider === "claude" && governingProject(this.hooks.projects?.() ?? [], current.boatProject, current.repo)?.neverPaidClaude) return "no";
    if (parseAutoRetryRecord(this.store.latestEvent(task.id, AUTO_RETRY_RECORD)?.text)?.failed === turn.key) return "tried";
    const marker = chatTurnMarker();
    const claimed = this.store.transition(task.id, ["running"], { promptId: marker, turns: task.turns + 1 }, { promptId: task.promptId });
    if (claimed === null) return "wait";
    this.store.addEvent(task.id, AUTO_RETRY_RECORD, JSON.stringify({ version: 1, failed: turn.key, promptId: marker }));
    const restore = () => this.store.transition(task.id, ["running"], { promptId: task.promptId, turns: task.turns }, { promptId: marker });
    let sent;
    try {
      sent = await chat.send(task.threadId, steerRetryPrompt(turn.steers), { steer: false });
    } catch (error) {
      this.hooks.log.warn(`steer retry: send ${task.threadId}: ${errorText(error)}`);
      // Back on the failed turn, which the caller now records as failed.
      restore();
      return "unsent";
    }
    if (sent.delivery === "queued") {
      // bb queued it (a turn got there first, or a hold): never leave it waiting to run after newer work.
      if (sent.queuedMessageId !== null) {
        // Guarded before the delete: until bb's queue no longer lists it, the dispatch hook refuses this exact row.
        this.store.guardQueuedMessage(task.threadId, sent.queuedMessageId);
        const removed = await chat.withdraw(task.threadId, sent.queuedMessageId).catch(() => "stuck" as const);
        this.store.settleQueuedGuard(sent.queuedMessageId, removed);
        if (removed === "stuck") {
          this.hooks.log.warn(`steer retry: couldn't remove the queued retry ${sent.queuedMessageId} from ${task.threadId}; it stays refused if bb ever dispatches it`);
        }
      }
      restore();
      this.skipRetry({ ...task, promptId: marker }, turn.key, `bb queued it (${sent.waitingOn ?? "waiting"})`);
      // Behind a turn that started meanwhile, the task follows that turn; behind a hold, the failure stands.
      return sent.waitingOn === "thread-busy" || sent.waitingOn === "turn-starting" ? "wait" : "unsent";
    }
    this.store.addEvent(task.id, AUTO_RETRY_EVENT, AUTO_RETRY_TEXT);
    this.chatTurnSeen.delete(task.id);
    if (task.hostId !== null) this.suspendedHosts.delete(task.hostId);
    return "retried";
  }

  /** The retry of a failed turn won't happen: record it as skipped, so nothing sends it later. */
  private skipRetry(task: Task, failed: string, why: string): void {
    this.store.addEvent(task.id, AUTO_RETRY_RECORD, JSON.stringify({ version: 1, failed, promptId: task.promptId ?? "", dropped: true }));
    this.store.addEvent(task.id, AUTO_RETRY_SKIPPED_EVENT, AUTO_RETRY_SKIPPED_TEXT);
    this.hooks.log.info(`steer retry: skipped for task ${task.id} in ${task.threadId}: ${why} (turn ${failed})`);
  }

  /**
   * No turn has ended since the plugin opened the task's current chat (its
   * "chat" event): the chat has no earlier answer to compare with.
   */
  private firstTurnInChat(task: Task): boolean {
    if (task.threadId === null) return false;
    const events = this.store.events(task.id, 200);
    for (let index = events.length - 1; index >= 0; index -= 1) {
      const event = events[index]!;
      if (event.kind === "finished") return false;
      if (event.kind === "chat" && event.text === task.threadId) return true;
    }
    return false;
  }

  /** bb chats keep one agent: a handover opens a new chat in the task's workspace. */
  private async openHandoverChat(
    task: Task,
    next: {
      provider: Provider;
      model: string | null;
      reasoningEffort: string | null;
      tier: Tier | null;
      /** from-boat: the move's read-up turn hit a usage limit; the next agent reads up instead. */
      why: "usage-limit" | "switch" | "from-boat";
      message: string | null;
    },
  ): Promise<string> {
    // Core can replace a task chat's environment without changing its thread.
    // The current chat attachment wins over the registry's old non-null id.
    const current = task.threadId ? await this.hooks.chat!.state(task.threadId) : null;
    const environmentId = current?.environmentId ?? task.environmentId;
    if (environmentId !== null && environmentId !== task.environmentId) this.store.update(task.id, { environmentId });
    if (environmentId === null) {
      throw new TaskError(`Task ${task.id}'s workspace is unknown, so another agent can't join it.`, "task_not_dispatched", "Start a new task.");
    }
    const settings = await this.settings();
    const { extraProtectedBranches } = settings;
    const fromBoat =
      next.why === "from-boat"
        ? {
            latestReport: task.result ? clipResult(task.result, 8_000) : null,
            extraInstructions: this.standingInstructions(task, settings),
          }
        : {};
    // A new agent in the same sandbox: a stop that cut off background work concerns it too.
    const note = await this.resumeNoteFor(task.id);
    if (task.sandboxId) await this.codexHealth(this.sandboxProvider(task), task.sandboxId, next.provider, line => this.store.addEvent(task.id, "machine", line), this.hooks.lifecycle);
    const spawned = await this.hooks.chat!.spawn({
      taskId: task.id,
      title: this.chatTitle(task, next.provider),
      prompt: this.withNote(note, composeHandoverPrompt({
        ...fromBoat,
        taskId: task.id,
        role: task.role,
        title: task.title,
        brief: task.brief,
        workspace: this.handoverWorkspace(task, extraProtectedBranches),
        // A task that moved from boat: its headless conversation stays readable.
        transcriptPath: this.store.latestEvent(task.id, "moved-to-chat") !== null ? transcriptPath(task.id) : null,
        fromProvider: task.provider,
        fromThreadId: task.threadId,
        why: next.why,
        message: next.message,
        tier: next.tier,
        provider: next.provider,
        effort: next.reasoningEffort,
        evidence: this.hasEvidence(task.id),
        sandboxLine: this.sizes.lineFor(task, "chat"),
      })),
      provider: next.provider,
      model: next.model,
      effort: next.reasoningEffort,
      parentThreadId: this.parentChat(task),
      projectId: this.chatProject(task),
      where: { kind: "environment", environmentId },
    });
    this.noteSent(task.id, note);
    this.store.addEvent(task.id, "chat", spawned.threadId);
    this.recordChat(task.id, spawned.threadId, next.provider, next.model, next.reasoningEffort);
    return spawned.threadId;
  }

  /** Removing payment permission does not release the task's provider choice. */
  private claudeRoutingPinned(task: Task): boolean {
    return task.provider === "claude" && (task.designClaudePreference === true || task.claudePaidContinuation === true ||
      task.claudePaidContinuationRevoked === true && task.claudeNormalRouting !== true);
  }

  /** The same running turn must still permit automatic provider substitution. */
  private canAutomaticallyFailover(task: Task): boolean {
    const current = this.store.get(task.id);
    return current !== null && current.status === "running" && current.provider === task.provider &&
      current.promptId === task.promptId && current.threadId === task.threadId && current.conversationId === task.conversationId &&
      !this.claudeRoutingPinned(current);
  }

  /** Consent bypasses extra-usage observations, never a known route or login blocker. */
  private async assertScopedClaudeCurrent(task: Task, signal?: AbortSignal): Promise<void> {
    if (task.claudePaidContinuation !== true || task.claudePaidContinuationRevoked === true || task.provider !== "claude" || task.role === "review") return;
    const quotas = await this.hooks.quotas?.read(signal, { fresh: true }).catch(() => null);
    signal?.throwIfAborted(); this.hooks.lifecycle.throwIfAborted();
    const settings = await this.settings();
    signal?.throwIfAborted(); this.hooks.lifecycle.throwIfAborted();
    const current = this.store.get(task.id);
    if (!current || current.claudePaidContinuation !== true || current.claudePaidContinuationRevoked === true || current.provider !== "claude" || current.threadId !== task.threadId || current.status === "done" || current.status === "cancelled") {
      throw new TaskError("This task's Claude continuation permission changed. Review its current state before continuing.", "claude_continuation_revoked");
    }
    if (onlyAgent(settings.agents) === "codex" || settings.notConnectedAgents.includes("claude") || quotas?.get("claude")?.paidAttemptAllowed !== true) {
      throw new TaskError("Claude's account route or login is unavailable. Reconnect the permitted Claude account before continuing this task.", "claude_continuation_unavailable");
    }
    if (governingProject(this.hooks.projects?.() ?? [], current.boatProject, current.repo)?.neverPaidClaude) {
      throw new TaskError("This project does not permit paid Claude continuation. Review the project policy before continuing.", "claude_continuation_unavailable");
    }
  }

  private claudeConsentInstructions(task: Task): string {
    return task.claudePaidContinuation === true && task.claudePaidContinuationRevoked !== true
      ? `[boat owner consent for ${task.id}] This task alone may continue on Claude using remaining included allowance and permitted paid usage. This supersedes only an earlier no-paid-usage instruction for this task. Upstream decides billing and availability; no wallet balance is known. It authorizes no other task, review, provider, or purchase. All other task requirements still apply.`
      : "";
  }

  /** The settings' and the project's standing instructions for a task's agent. */
  private standingInstructions(task: Task, settings: BoatSettings): string {
    return [settings.workerInstructions, ...(this.hooks.projectInstructions?.(task.boatProject, task.repo) ?? []), this.claudeConsentInstructions(task)].filter((part) => part.trim() !== "").join("\n\n");
  }

  /** Where a task's code is, for a chat that takes it over (a handover, a move from boat). */
  private handoverWorkspace(task: Task, extraProtected: string[]): WorkspaceInfo {
    return {
      repo: task.repo,
      repoPath: task.repoPath,
      branch: task.branch,
      baseBranch: task.baseBranch,
      prUrl: task.prUrl,
      extraRepos: task.extraRepos.filter((extra): extra is { repo: string; baseBranch: string; path: string } => typeof extra.path === "string"),
      protectedBranches: protectedBranches(
        null,
        [task.baseBranch, ...task.extraRepos.map((extra) => extra.baseBranch), ...this.projectBaseBranches([task.repo, ...task.extraRepos.map((extra) => extra.repo)])],
        alwaysProtectedBranches(extraProtected),
      ),
      delivery: task.delivery,
    };
  }

  /**
   * A new turn on reviewed work: the old verdict no longer covers it. An
   * approval of a recorded head is the exception: it's on hold while the
   * turn runs (holdApproval), and stays only if the turn's end finds that
   * head unchanged (settleApprovalAfterTurn).
   */
  private markChangedSinceReview(task: Task): void {
    if (task.role !== "implement") return;
    const last = this.store.latestEvent(task.id, "review");
    if (last === null || /^Changed since/.test(last.text)) return;
    if (this.holdApproval(task)) return;
    this.store.addEvent(task.id, "review", "Changed since the last review");
  }

  /**
   * A turn starts on approved work (a follow-up, the user writing in the
   * worker chat, a move to a chat): nothing ships or merges on the approval
   * until the turn's end finds the approved commits unchanged and records
   * them again. True when there was an approval to hold.
   */
  private holdApproval(task: Task): boolean {
    if (task.role !== "implement") return false;
    const approval = this.recordedApproval(task.id);
    if (approval === null) return false;
    if (!approvalOnHold(this.store, task.id)) {
      this.store.addEvent(task.id, REVIEW_HOLD, `A turn started: review ${approval.reviewId}'s approval can't be used until the turn ends, and only if it leaves the approved commits as they are`);
    }
    return true;
  }

  /** A turn that never started after all (nothing reached the agent): the approval it held counts again. */
  private releaseApprovalHold(task: Task): void {
    const approval = this.recordedApproval(task.id);
    if (approval !== null && approvalOnHold(this.store, task.id)) this.store.addEvent(task.id, "review-head", approval.record);
  }

  /**
   * A ship on its way, after each awaited step and last before its push:
   * the task is still on the turn it was on when the ship started, as idle
   * (or failed) as it was, and no follow-up or move to a chat is on its way
   * to it. A turn that started meanwhile, or started and ended, stops the
   * ship: its approval wasn't usable while that turn ran. (A task closed on
   * the same turn isn't a turn: the ship's own last word says so.)
   */
  assertSameTurn(started: Pick<Task, "id" | "status" | "promptId" | "turns">, during: string, action: "push" | "merge" = "push"): void {
    const now = this.store.get(started.id);
    const sending = this.sending.has(started.id) || this.moves.has(started.id);
    const sameTurn = now !== null && now.promptId === started.promptId && now.turns === started.turns;
    if (!sending && sameTurn && (now.status === started.status || now.status === "done" || now.status === "cancelled")) return;
    const running = sending || now === null || now.status === "running" || now.status === "starting";
    throw new TaskError(
      `Not ${action === "merge" ? "merged" : "shipped"}: ${running ? "a turn started" : "a turn ran"} on task ${started.id} ${during}, and nothing was ${action === "merge" ? "merged" : "pushed"}.`,
      "task_running",
      `${action === "merge" ? "Merge" : "Ship"} it again once the turn has ended: its approval counts again only if the turn left the approved commits as they were.`,
    );
  }

  /**
   * The task's latest review when it's an approval, with the head it recorded
   * (settleReview's "review-head"): each repo's head in the sandbox, or the
   * pull request's head. Null otherwise (no head recorded: nothing to compare).
   */
  private recordedApproval(taskId: string): { reviewId: string; record: string; heads: RepoHead[] | null; pr: { url: string; head: string } | null } | null {
    const review = this.store.latestEvent(taskId, "review")?.text ?? null;
    if (reviewState(review) !== "approve") return null;
    const reviewId = /^Review (\S+): /.exec(review!)?.[1];
    const recorded = this.store.latestEvent(taskId, "review-head");
    if (!reviewId || recorded === null) return null;
    let parsed: { reviewId?: unknown; heads?: unknown; pr?: { url?: unknown; head?: unknown } | null };
    try {
      parsed = JSON.parse(recorded.text) as typeof parsed;
    } catch {
      return null;
    }
    if (parsed.reviewId !== reviewId) return null;
    const heads = Array.isArray(parsed.heads) && parsed.heads.length > 0 ? (parsed.heads as RepoHead[]) : null;
    const pr = typeof parsed.pr?.url === "string" && typeof parsed.pr.head === "string" ? { url: parsed.pr.url, head: parsed.pr.head } : null;
    return heads === null && pr === null ? null : { reviewId, record: recorded.text, heads, pr };
  }

  /**
   * After an implementation's turn ends (finished, failed or cut off): an
   * approving review stays valid while the head it approved is still the
   * task's head in every repo the task touches (or its pull request's head).
   * A turn that moved one (a new commit, an amend, a rebase), or whose heads
   * couldn't be read, takes the approval away; a turn that left them as they
   * were records them again, as of now (a turn that ended after the record
   * otherwise reads as one that moved them, src/team/review-recommendation.ts).
   * The ship-time head checks stay as they are. Never fails the turn.
   */
  private async settleApprovalAfterTurn(task: Task): Promise<void> {
    if (task.role !== "implement") return;
    const approval = this.recordedApproval(task.id);
    if (approval === null) return;
    let unchanged = false;
    if (approval.pr !== null) {
      const facts = task.repo !== null && task.prUrl !== null ? await getPullRequest(task.repo, task.prUrl, this.hooks.lifecycle).catch(() => null) : null;
      unchanged = facts !== null && facts.url === approval.pr.url && facts.head === approval.pr.head;
    } else {
      const now = await this.readHeads(task, this.hooks.lifecycle);
      unchanged = now !== null && sameHeads(approval.heads!, now);
    }
    if (this.hooks.lifecycle.aborted) return;
    // Only for the turn it read and the approval it compared: a newer turn's end checks again.
    const current = this.store.get(task.id);
    if (current === null || current.promptId !== task.promptId || current.status === "running" || current.status === "starting") return;
    if (this.recordedApproval(task.id)?.record !== approval.record) return;
    if (unchanged) {
      const heads = approval.pr !== null ? [approval.pr.head] : approval.heads!.map((repo) => repo.head);
      this.store.addEvent(task.id, "review-head", approval.record);
      this.store.addEvent(task.id, "review-kept", `The turn didn't change the commits review ${approval.reviewId} approved (${heads.map(shortSha).join(", ")}): its approval still covers them`);
    } else {
      this.store.addEvent(task.id, "review", "Changed since the last review");
    }
    this.hooks.changed([task.id]);
  }

  /** Passive native registrations never transfer core's chat or machine ownership. */
  private isNativeChat(task: Task): boolean {
    return task.runner === "chat" && !task.ownsSandbox && this.store.latestEvent(task.id, "native-chat") !== null;
  }

  /** Remove a task's machine (and so its sandbox) when no other open task uses it. */
  private async removeMachineIfUnused(task: Task): Promise<"deleted" | "kept" | "none"> {
    if (task.sandboxId && this.store.macLeases.held(task.sandboxId).length) return "kept";
    if (task.hostId === null || this.hooks.chat === undefined) return "none";
    if (this.isNativeChat(task)) return "kept";
    const shared =
      this.store.list({ statuses: OPEN_STATUSES, limit: 1000 }).some((other) => other.id !== task.id && other.hostId === task.hostId) ||
      (task.sandboxId !== null && this.store.liveSandboxTasks(task.sandboxId).some((other) => other.id !== task.id));
    if (shared) return "kept";
    // Core may have unrelated chats or background work outside this task registry.
    if (await this.hooks.chat.machineBusy(task.hostId).catch(() => true)) return "kept";
    try {
      // A moved task's machine may still carry the keep flag (a restart between the switch and the settle).
      if (this.store.latestEvent(task.id, "moved-to-chat") !== null) {
        const key = await this.hooks.chat.machineKey(task.hostId).catch(() => null);
        if (key !== null) await this.hooks.chat.settleMachine(key);
      }
      await this.hooks.chat.removeMachine(task.hostId);
      this.store.addEvent(task.id, "sandbox", task.sandboxProvider === "ownmac" ? "Removed the task’s bb machine; Your Mac and checkout stay." : `Removed bb machine ${task.hostId} and its sandbox ${task.sandboxId ?? ""}`.trim());
      await this.dropMachineSources(task.hostId);
      return "deleted";
    } catch (error) {
      this.store.addEvent(task.id, "sandbox", `Couldn't remove bb machine ${task.hostId}: ${errorText(error)}`);
      return "kept";
    }
  }

  /** React to a bb thread event for a worker chat right away (the poll is the backstop). */
  async syncChatThread(threadId: string, hint: ChatHint): Promise<void> {
    if (this.hooks.chat === undefined) return;
    const task = this.store.byThread(threadId);
    // Only the task's current chat counts (an old handover chat is history).
    if (task === null || task.runner !== "chat" || task.threadId !== threadId) return;
    if (task.status === "starting" || task.status === "done" || task.status === "cancelled") return;
    if (await this.syncChat(task, Date.now(), hint)) {
      this.hooks.changed([task.id]);
      await this.deliverPending();
    }
  }

  /** Bring a chat task up to date before acting on its status. */
  async refreshChatTask(idOrPrefix: string): Promise<Task> {
    const task = this.mustGet(idOrPrefix);
    if (task.runner === "chat" && task.threadId !== null && task.status === "running" && this.hooks.chat !== undefined) {
      if (await this.syncChat(task, Date.now())) this.hooks.changed([task.id]);
    }
    return this.store.get(task.id) ?? task;
  }

  /**
   * Stop, resume or delete a sandbox by hand. A worker chat's sandbox is a bb
   * machine: those go through bb, or bb's view of the machine breaks.
   */
  private environmentCacheByName = new Map<string, { at: number; info: Promise<EnvironmentInfo>; ok: boolean }>();

  /**
   * A boat environment's setup (secret NAMES only): cached for five minutes,
   * a failure for one; callers at the same time share one boat call.
   */
  environmentInfo(name: string, signal?: AbortSignal): Promise<EnvironmentInfo> {
    const hit = this.environmentCacheByName.get(name);
    if (hit && Date.now() - hit.at < (hit.ok ? 5 * 60_000 : 60_000)) return hit.info;
    const entry = { at: Date.now(), info: this.sandboxProviders.default.environmentInfo(name, signal), ok: true };
    entry.info.catch(() => {
      entry.ok = false;
    });
    this.environmentCacheByName.set(name, entry);
    return entry.info;
  }

  private aiProxyCache: { at: number; value: Promise<AiProxyState | null>; known: boolean } | null = null;

  /** The account's AI credentials proxy and its price (null: couldn't tell): cached like an environment, unknown for one minute. */
  private aiProxy(signal?: AbortSignal): Promise<AiProxyState | null> {
    const hit = this.aiProxyCache;
    if (hit && Date.now() - hit.at < (hit.known ? 5 * 60_000 : 60_000)) return hit.value;
    const entry = { at: Date.now(), value: this.sandboxProviders.default.aiProxy(signal).catch(() => null), known: true };
    void entry.value.then((value) => {
      entry.known = value !== null && value.enabled !== null;
    });
    this.aiProxyCache = entry;
    return entry.value;
  }

  /**
   * What a project's workers can reach: per repo, boat's GitHub access (the
   * last check inside a sandbox, and the environment's listing), the
   * environment's secret names, and what else it passes in (boat
   * credentials, real AI keys or placeholders).
   */
  async projectAccess(project: Pick<OrchestratorProject, "repos" | "environment"> & { id?: string }, signal?: AbortSignal): Promise<ProjectAccess> {
    const settings = await this.settings();
    // A project on a provider without named environments (Instabox): no environment, nothing of boat's to report.
    const runsOn = this.sandboxProviders.forProject(governingProject(this.hooks.projects?.() ?? [], project.id ?? null, project.repos[0]?.repo ?? null));
    if (!runsOn.caps.environments) {
      return {
        environment: null,
        error: null,
        secretNames: [],
        secretFiles: [],
        passGithub: null,
        passSecrets: null,
        passAgentsCredentials: null,
        passSandboxCredentials: null,
        proxyAiCredentials: null,
        aiProxy: null,
        aiProxyPrice: null,
        repos: project.repos.map((entry) => ({ repo: entry.repo, baseBranch: entry.baseBranch, environmentPermission: null, lastCheck: this.store.repoAccess(entry.repo) })),
      };
    }
    let environment = project.environment || settings.environment || null;
    let info: EnvironmentInfo | null = null;
    let error: string | null = null;
    const accountProxy = this.aiProxy(signal);
    try {
      // No environment named: boat uses its default one.
      if (environment === null) environment = await this.sandboxProviders.default.defaultEnvironment(signal);
      if (environment !== null) info = await this.environmentInfo(environment, signal);
      else error = "boat has no default environment";
    } catch (failure) {
      error = errorText(failure);
    }
    const proxied = info?.safeForThirdParties === true && info.proxyAiCredentials === true;
    const account = await accountProxy;
    return {
      environment,
      error,
      secretNames: info?.secretNames ?? [],
      secretFiles: info?.secretFiles ?? [],
      passGithub: info?.passGithub ?? null,
      passSecrets: info?.passSecrets ?? null,
      passAgentsCredentials: info?.passAgentsCredentials ?? null,
      passSandboxCredentials: info?.passSandboxCredentials ?? null,
      proxyAiCredentials: info?.proxyAiCredentials ?? null,
      aiProxy: proxied ? true : (account?.enabled ?? null),
      aiProxyPrice: account === null ? null : aiProxyPrice(account),
      repos: project.repos.map((entry) => {
        const listed = info?.repos.find((repo) => repo.repo.toLowerCase() === entry.repo.toLowerCase());
        const checked = this.store.repoAccess(entry.repo);
        return {
          repo: entry.repo,
          baseBranch: entry.baseBranch,
          environmentPermission: listed?.permission ?? null,
          lastCheck: checked,
        };
      }),
    };
  }

  /** Save a sandbox's state under a name, for `--from` (a project's snapshot). */
  async saveSnapshot(sandboxId: string, name: string, signal?: AbortSignal): Promise<{ name: string; sizeBytes: number | null }> {
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/.test(name)) {
      throw new TaskError(`"${name}" isn't a snapshot name.`, "invalid_value", "Use letters, digits, dots, dashes and underscores (up to 80).");
    }
    this.sizes.assertSandboxNotResizing(sandboxId); // sizes
    // A bb machine's disk holds bb's login for this server: a snapshot of it would
    // carry that into every sandbox started from it, untrusted repos' included.
    if (await this.sandboxHasBb(sandboxId)) {
      throw new TaskError(
        `Sandbox ${sandboxId} runs bb (a task chat's or orchestrator's machine), so it can't be a snapshot.`,
        "invalid_value",
        "Snapshot a plain sandbox (`bb boat sandbox new`, set it up, then snapshot it).",
      );
    }
    try {
      const saved = await this.sandboxProvider(sandboxId).snapshot(sandboxId, name, signal);
      const checks = this.store.sandboxTasks(sandboxId).filter(task => task.runner === "boat" && task.role === "custom" && task.reason === `Project snapshot check: ${task.boatProject}`);
      for (const task of checks) this.store.addEvent(task.id, "snapshot-saved", `Saved snapshot ${saved.name}`);
      if (checks.length) this.hooks.changed(checks.map(task => task.id));
      return saved;
    } catch (error) {
      throw snapshotError(error, name) ?? error;
    }
  }

  /** Every enabled provider's saved snapshots, each with its provider's id; the allowance is the default provider's. */
  async snapshots(signal?: AbortSignal): Promise<{ snapshots: (SavedSnapshot & { provider: string })[]; included: number | null; used: number | null; failed: { provider: string; error: string }[] }> {
    try {
      const { results, failed } = await this.eachProvider((provider) => provider.snapshots(signal));
      const first = results.find((entry) => entry.provider === this.sandboxProviders.default) ?? null;
      return {
        snapshots: results.flatMap(({ provider, value }) => value.snapshots.map((snapshot) => ({ ...snapshot, provider: provider.id }))),
        included: first?.value.included ?? null,
        used: first?.value.used ?? null,
        failed: failed.map(({ provider, error }) => ({ provider: provider.id, error: errorText(error) })),
      };
    } catch (error) {
      throw snapshotError(error, null) ?? error;
    }
  }

  /** A boat resume within the account's wake pacing (src/wake-pacer.ts). */
  private async pacedResume<T>(sandboxId: string, resume: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    // Only a provider whose wakes are paced (boat.dev): another's resume takes no slot and sets no hold.
    const permit = this.sandboxProvider(sandboxId).caps.pacedWakes === true ? await this.hooks.wakes?.pacer.acquire({ signal, ids: wakeIds({ sandboxId }) }) : undefined;
    try {
      const result = await resume();
      await permit?.succeeded();
      return result;
    } catch (error) {
      if (signal?.aborted !== true) await permit?.failed();
      throw error;
    }
  }

  /** keepPlan: a resume the plugin makes itself (a ship), not someone asking: the sandbox's retry plan stays. */
  async sandboxAction(sandboxId: string, action: "stop" | "resume" | "delete", ttlSeconds: number, signal?: AbortSignal, options: { keepPlan?: boolean } = {}): Promise<void> {
    if (action!=="resume") this.store.macLeases.recordReleaseIntent(sandboxId,action);
    if (this.macCleaning.has(sandboxId)) throw new TaskError("This Mac is cleaning up a failed start. Try again once cleanup finishes.", "sandbox_busy");
    if (this.isMovingSandbox(sandboxId)) {
      throw new TaskError(`A task is moving to a task chat in sandbox ${sandboxId}.`, "task_busy", "Try again once the chat is open (in about a minute).");
    }
    this.sizes.assertSandboxNotResizing(sandboxId); // sizes
    const hostId = this.hooks.chat === undefined ? null : this.store.hostForSandbox(sandboxId);
    // Asked for explicitly: the sandbox's retry plan starts over (src/wake-retry.ts).
    if (action === "resume" && options.keepPlan !== true) await this.hooks.wakes?.forget(sandboxId);
    if (hostId === null) {
      const sandboxProvider = this.sandboxProvider(sandboxId);
      if (action === "stop") {
        await this.trimBeforeStop(sandboxId, signal);
        await sandboxProvider.stop(sandboxId, signal);
      } else if (action === "resume") await this.pacedResume(sandboxId, () => sandboxProvider.resume(sandboxId, { ttlSeconds, signal }), signal);
      else await sandboxProvider.delete(sandboxId, signal);
      this.observedSandboxStates.set(sandboxId, action === "stop" ? "stopped" : action === "resume" ? "running" : "deleted");
      return;
    }
    const chat = this.hooks.chat!;
    if (action === "stop") {
      // Someone asked for it: what ran there, the watchdog tells from what it saw.
      await chat.suspendMachine(hostId);
      this.suspendedHosts.add(hostId);
    } else if (action === "resume") {
      await chat.resumeMachine(hostId);
      this.suspendedHosts.delete(hostId);
      this.store.resetPreviewHealthForSandbox(sandboxId);
    } else {
      for (const task of this.store.liveSandboxTasks(sandboxId)) {
        for (const threadId of this.store.chatThreads(task.id)) await chat.archive(threadId).catch(() => undefined);
      }
      await chat.removeMachine(hostId);
      await this.dropMachineSources(hostId);
    }
    this.observedSandboxStates.set(sandboxId, action === "stop" ? "stopped" : action === "resume" ? "running" : "deleted");
  }

  /**
   * Another chat in a worker's workspace, composed in bb's own composer (any
   * agent and model): it shares the checkout and sits next to the worker's chat.
   */
  async openWorkspaceChat(idOrPrefix: string, request: ComposerRequest): Promise<string> {
    const chat = this.hooks.chat;
    const task = this.mustGet(idOrPrefix);
    if (chat === undefined || task.runner !== "chat" || task.threadId === null) {
      throw new TaskError(`Task ${task.id} has no task chat.`, "not_a_worker");
    }
    if (task.status === "done" || task.status === "cancelled") {
      throw new TaskError(`Task ${task.id} is ${task.status}; its workspace may be gone.`, "task_closed", "Start a new task instead.");
    }
    const current = await chat.state(task.threadId);
    const environmentId = current?.environmentId ?? task.environmentId;
    if (environmentId !== null && environmentId !== task.environmentId) this.store.update(task.id, { environmentId });
    if (environmentId === null) throw new TaskError(`Task ${task.id}'s workspace isn't ready yet.`, "task_not_dispatched", "Try again in a moment.");
    if (task.sandboxId) await this.codexHealth(this.sandboxProvider(task), task.sandboxId, request.providerId, line => this.store.addEvent(task.id, "machine", line), this.hooks.lifecycle);
    const { threadId } = await chat.spawnComposed({
      taskId: task.id,
      request,
      parentThreadId: task.orchestratorThreadId,
      projectId: this.chatProject(task),
      environmentId,
    });
    this.recordWorkspaceChat(task, threadId, request.providerId, request.model, request.reasoningLevel);
    return threadId;
  }

  /**
   * A chat someone opened in a worker's workspace with bb's own "+" (the
   * sidebar's workspace row): it becomes part of the task and nests under the
   * orchestrator like the others.
   */
  async adoptWorkspaceChat(thread: { id: string; environmentId: string | null; providerId: string | null; parentThreadId: string | null }): Promise<boolean> {
    if (this.hooks.chat === undefined || thread.environmentId === null) return false;
    const task = this.store.taskByEnvironment(thread.environmentId);
    if (task === null || this.store.byThread(thread.id) !== null || thread.id === task.orchestratorThreadId) return false;
    this.recordWorkspaceChat(task, thread.id, thread.providerId, null, null);
    if (thread.parentThreadId === null && task.orchestratorThreadId !== null) {
      await this.hooks.chat.adopt(thread.id, task.orchestratorThreadId).catch((error) => this.hooks.log.warn(`adopt ${thread.id}: ${errorText(error)}`));
    }
    return true;
  }

  private recordWorkspaceChat(task: Task, threadId: string, providerId: string | null, model: string | null, effort: string | null): void {
    const provider: Provider | null = providerId === "codex" ? "codex" : providerId === "claude-code" ? "claude" : null;
    this.store.addEvent(task.id, "chat-extra", threadId);
    if (provider !== null) this.recordChat(task.id, threadId, provider, model, effort);
    this.hooks.changed([task.id]);
  }

  /**
   * Standing instructions for a chat in a worker's workspace (not the
   * worker's own chat, whose brief says it all): where the code is, and that
   * other agents work there too.
   */
  workspaceInstructions(environmentId: string, threadId: string): string | null {
    const task = this.store.taskByEnvironment(environmentId);
    if (task === null || task.threadId === threadId) return null;
    const safe = (text: string | null) => (text ?? "").replace(/[`\n\r]/g, " ").slice(0, 200);
    const lines = [
      `You're in the workspace of the Harbormaster task ${task.id} "${safe(task.title)}", in a boat.dev cloud sandbox.`,
      task.repoPath ? `- The checkout is at ${safe(task.repoPath)}${task.branch ? `, on the branch ${safe(task.branch)}` : ""}${task.baseBranch ? ` (base ${safe(task.baseBranch)})` : ""}. Work there.` : null,
      task.threadId ? `- Another agent works here too (the task chat, @thread:${task.threadId}). Don't switch its branch or push to it unless asked; push your own branch if you change code.` : null,
      "- Never push to a base branch or merge pull requests; a git hook refuses such pushes.",
      this.hasEvidence(task.id)
        ? "- The sandbox is deleted when the task closes: upload screenshots and recordings you make with `evidence-upload <files or folders> --name <short label>` and share the links it prints, never sandbox paths."
        : null,
    ];
    return lines.filter(Boolean).join("\n");
  }

  /** Which agent, model and effort a chat of the task started with (for the workspace strip). */
  private recordChat(taskId: string, threadId: string, provider: Provider, model: string | null, effort: string | null): void {
    this.store.addEvent(taskId, "chat-info", JSON.stringify({ threadId, provider, model, effort }));
  }

  /** The agent, model and effort each of a task's chats started with. */
  chatInfo(taskId: string): Map<string, { provider: Provider; model: string | null; effort: string | null }> {
    const info = new Map<string, { provider: Provider; model: string | null; effort: string | null }>();
    for (const event of this.store.events(taskId, 500)) {
      if (event.kind !== "chat-info") continue;
      try {
        const parsed = JSON.parse(event.text) as { threadId?: string; provider?: Provider; model?: string | null; effort?: string | null };
        if (parsed.threadId && (parsed.provider === "claude" || parsed.provider === "codex")) {
          info.set(parsed.threadId, { provider: parsed.provider, model: parsed.model ?? null, effort: parsed.effort ?? null });
        }
      } catch {
        // Not ours.
      }
    }
    return info;
  }

  /** The orchestrator says this task's work is ready for the user to look at. */
  markReady(idOrPrefix: string, note: string): Task {
    const task = this.mustGet(idOrPrefix);
    if (task.status !== "idle") {
      throw new TaskError(
        `Task ${task.id} is ${task.status}; only a task whose turn finished can be ready for review.`,
        "task_not_idle",
        "Wait for its [boat] message, then mark it ready.",
      );
    }
    const updated = this.store.update(task.id, { readyAt: new Date().toISOString(), readyNote: clip(note.trim().replace(/\s+/g, " "), 300) || null }) ?? task;
    this.store.addEvent(task.id, "ready", note.trim() ? `Ready for review: ${clip(note.trim(), 300)}` : "Ready for review");
    this.hooks.changed([task.id]);
    return updated;
  }

  /** A worker chat's state, or null (no chat runner, or the chat is gone). */
  async chatState(threadId: string): Promise<{ status: string; updatedAt: number | null } | null> {
    return (await this.hooks.chat?.state(threadId).catch(() => null)) ?? null;
  }

  /** Stop a task's running turn (the task stays open). */
  async interruptTask(idOrPrefix: string, signal?: AbortSignal): Promise<Task> {
    const task = this.mustGet(idOrPrefix);
    if (task.runner === "chat") {
      if (task.threadId === null || this.hooks.chat === undefined) {
        throw new TaskError(`Task ${task.id} has no running chat.`, "task_not_dispatched");
      }
      // Before the stop: a failure the plugin hasn't settled yet must not be retried after it.
      this.store.addEvent(task.id, INTERRUPT_REQUESTED_EVENT, "Interrupt requested");
      await this.hooks.chat.stop(task.threadId);
    } else {
      if (task.sandboxId === null || task.conversationId === null) {
        throw new TaskError(`Task ${task.id} has no running conversation.`, "task_not_dispatched");
      }
      await this.sandboxProvider(task).interrupt(task.sandboxId, task.conversationId, signal);
    }
    return task;
  }

  /** Effective automatic policy; manual review requests remain possible for none. */
  async reviewPolicy(task: Task, machine: Reviewer | null = null): Promise<ReturnType<typeof resolveReviewer>> {
    const project = reviewerSchema.safeParse(this.hooks.projectReviewer?.(task.projectId, task.repo));
    return resolveReviewer(machine, project.success ? project.data : null, (await this.settings()).reviewProvider);
  }

  /** Read core's actual idle/queue/background state; never alter its lifecycle. */
  async nativeReviewIdle(task: Task): Promise<boolean> {
    if (!this.isNativeChat(task) || !task.threadId || !this.hooks.chat || (task.sandboxId !== null && this.holdsSandbox(task.sandboxId))) return false;
    const state = await this.hooks.chat.state(task.threadId);
    return state !== null && state.status === "idle" && !state.archived && state.queued === 0 && state.backgroundAgents === 0 && (state.workflows ?? 0) === 0 &&
      (state.environmentId === null || task.environmentId === null || state.environmentId === task.environmentId);
  }

  private assertNativeReviewSource(source: NativeReviewSource): Task {
    const task = this.mustGet(source.taskId);
    if (!this.isNativeChat(task) || task.role !== "implement" || task.delivery !== "pr" || task.status !== "idle" || reviewGeneration(task) !== source.generation || task.repo !== source.repo || task.prUrl !== source.prUrl) {
      throw new TaskError("The implementation changed before its automatic review could start.", "review_source_changed");
    }
    this.assertNotMoving(task.id);
    this.sizes.assertSandboxNotResizing(task.sandboxId, "Review once the sandbox move finishes.");
    if (task.sandboxId !== null && this.holdsSandbox(task.sandboxId)) throw new TaskError("The task sandbox is in use; automatic review is waiting.", "sandbox_busy");
    return task;
  }

  /** Build the input for a review of an implementation task (launch it with launchTask). */
  async reviewInput(
    implementationId: string,
    options: {
      brief?: string | null;
      provider?: Provider | null;
      model?: string | null;
      tier?: Tier | null;
      effort?: string | null;
      reason?: string | null;
      userApproved?: boolean;
      sandbox?: string | null;
      orchestratorThreadId?: string | null;
      projectId?: string | null;
      automatic?: boolean;
      signal?: AbortSignal;
    } = {},
  ): Promise<StartTaskInput> {
    const requestedAt = new Date().toISOString();
    const settings = await this.settings();
    const parent = await this.refreshChatTask(implementationId);
    // A review started mid-move would reuse a sandbox that's half a machine.
    this.assertNotMoving(parent.id);
    if (parent.status === "running" || parent.status === "starting") {
      throw new TaskError(`Task ${parent.id} is still running.`, "task_running", "Review it after its turn finishes.");
    }
    if (this.isNativeChat(parent)) {
      if (!parent.repo || !parent.prUrl) throw new TaskError("Waiting for the implementation to report its pull request before reviewing.", "review_source_unknown");
      pullRequestNumber(parent.repo, parent.prUrl);
    }
    const configured = reviewerSchema.safeParse(this.hooks.projectReviewer?.(options.projectId ?? parent.projectId, parent.repo));
    const projectReviewer = configured.success ? configured.data : null;
    if (options.automatic && projectReviewer === "none" && options.provider == null) throw new TaskError("Automatic reviews are off for this project.", "review_disabled");
    // Explicit project choices win; legacy manual defaults retain cross-model review.
    const provider =
      options.provider ?? (projectReviewer !== "none" ? projectReviewer : null) ??
      (parent.provider === settings.reviewProvider
        ? parent.provider === "claude"
          ? "codex"
          : "claude"
        : settings.reviewProvider);
    const brief =
      options.brief?.trim() ||
      `Review the implementation of "${parent.title}"${parent.prUrl ? ` in ${parent.prUrl}` : ""}${parent.branch ? ` on branch ${parent.branch}` : ""}. Focus on correctness, regressions, tests, and whether it fully does what the original task asked.`;
    return {
      title: `Review: ${parent.title}`,
      role: "review",
      brief,
      repo: parent.repo,
      branch: parent.branch,
      baseBranch: parent.baseBranch,
      pr: parent.prUrl,
      provider,
      flexibleAgent: options.provider == null && (projectReviewer === null || projectReviewer === "none"),
      model: options.model ?? null,
      tier: options.tier ?? null,
      reasoningEffort: options.effort ?? null,
      reason: options.reason ?? null,
      userApproved: options.userApproved,
      // Unshipped commits live only in the implementer's sandbox: review them there.
      sandbox: reviewSandboxFor(parent, options.sandbox ?? null),
      parentTaskId: parent.id,
      orchestratorThreadId: options.orchestratorThreadId ?? parent.orchestratorThreadId,
      projectId: options.projectId ?? parent.projectId,
      requestedAt,
      signal: options.signal,
    };
  }

  // -------------------------------------------------------------------------
  // Continue as a chat: a headless task moves into a task chat

  /** A task's repos: its own and the other project repos it cloned. */
  private taskRepos(task: Task): string[] {
    return [task.repo, ...task.extraRepos.map((extra) => extra.repo)].filter((repo): repo is string => repo !== null);
  }

  /**
   * Every repo that ran in the task's sandbox: its own, then other tasks'
   * (closed ones too: what they left there stays when bb comes in).
   */
  private sandboxRepos(task: Task): string[] {
    const repos = this.taskRepos(task);
    const seen = new Set(repos.map((repo) => repo.toLowerCase()));
    for (const other of task.sandboxId === null ? [] : this.store.sandboxTasks(task.sandboxId)) {
      for (const repo of this.taskRepos(other)) {
        if (seen.has(repo.toLowerCase())) continue;
        seen.add(repo.toLowerCase());
        repos.push(repo);
      }
    }
    return repos;
  }

  /** The Untrusted repo badge: headless because the rules don't trust its repo, and bb was never installed on its sandbox. */
  untrustedRepo(task: Task): boolean {
    if (task.runner !== "boat" || this.store.latestEvent(task.id, "trust") === null) return false;
    return task.sandboxId === null || !this.store.sandboxHadBb(task.sandboxId);
  }

  /** bb was installed on this sandbox for a move (it may hold bb's files even after a rollback). */
  private bbWasInstalled(sandboxId: string): boolean {
    return this.store.sandboxHadBb(sandboxId);
  }

  /** The last try's failure text while nothing happened since (no new try, no new turn), else null. */
  private lastMoveFailure(taskId: string): string | null {
    const last = this.store
      .events(taskId, 200)
      .filter((event) => event.kind === "chat-move" || event.kind === "chat-move-failed" || event.kind === "failover" || HANDOVER_TURN_STARTS.has(event.kind))
      .at(-1);
    return last?.kind === "chat-move-failed" ? last.text : null;
  }

  /** Why the button isn't there at all (null: it is). */
  private moveHidden(task: Task): TaskError | null {
    if (this.hooks.chat === undefined) return new TaskError("This bb can't run task chats.", "chat_unavailable");
    if (task.runner === "chat") return new TaskError(`Task ${task.id} already runs as a task chat.`, "already_chat", "Open its chat.");
    if (task.status === "done" || task.status === "cancelled") return new TaskError(`Task ${task.id} is ${task.status}.`, "task_closed", "Start a new task instead.");
    if (task.status !== "starting" && (task.sandboxId === null || task.conversationId === null)) {
      return new TaskError(`Task ${task.id} never reached its agent.`, "task_not_dispatched", "Start a new task instead.");
    }
    return null;
  }

  /** The checks that need neither boat nor bb, in the order the user meets them. */
  private moveBlockerNow(task: Task): TaskError | null {
    const hidden = this.moveHidden(task);
    if (hidden !== null) return hidden;
    if (task.status === "starting") return new TaskError("The task is still starting.", "task_starting", "Wait for its first turn to end.");
    if (task.status === "running") return new TaskError("The agent's turn is running.", "task_running", "Wait for the turn to end, or Interrupt it.");
    if (this.moves.has(task.id)) return new TaskError(`Task ${task.id} is moving to a task chat.`, "task_busy", "It's open in about a minute.");
    if ((this.sending.get(task.id) ?? 0) > 0) return new TaskError("A follow-up is being sent to this task.", "task_busy", "Try again in a moment.");
    const sandboxId = task.sandboxId!;
    try {
      this.sizes.assertSandboxNotResizing(sandboxId, "Continue as a chat once the move to the new size is done."); // sizes
    } catch (error) {
      if (error instanceof TaskError) return error;
      throw error;
    }
    if (this.claims.has(sandboxId)) {
      return new TaskError("Something is using the task's sandbox right now (a ship, a preview or a follow-up).", "task_busy", "Try again in a moment.");
    }
    if (!this.store.pluginOwnsSandbox(sandboxId)) {
      return new TaskError(
        `Task ${task.id} runs in a sandbox the plugin didn't create, so bb isn't installed there.`,
        "sandbox_lent",
        `Start a new task as a chat instead (\`bb boat task start --chat --context-from ${task.id}\`).`,
      );
    }
    const other = this.store.liveSandboxTasks(sandboxId).find((entry) => entry.id !== task.id);
    if (other !== undefined) {
      return task.role === "review" && other.id === task.parentTaskId
        ? new TaskError(
            "A review that shares its task's sandbox can't move to a chat while that task is open.",
            "review_shares_sandbox",
            `Close task ${other.id} first, keeping its sandbox, then try again.`,
          )
        : new TaskError(`Task ${other.id} also works in this sandbox.`, "sandbox_shared", "Close it first, then try again.");
    }
    return null;
  }

  private async connectBlocker(): Promise<TaskError | null> {
    if (!this.hooks.connect) return null;
    const connect = await this.hooks.connect();
    if (connect.state !== "off") return null;
    return new TaskError("Task chats need bb Connect, which is off.", "connect_required", connect.fix ?? CONNECT_FIX);
  }

  /** What the sandbox says: gone, broken, or up (null: boat couldn't be read; the move itself will say). */
  private sandboxBlocker(task: Task, sandbox: Sandbox | null | undefined): TaskError | null {
    if (sandbox === null) {
      return new TaskError(`Task ${task.id}'s sandbox is gone.`, "sandbox_gone", `Start a new task; \`--context-from ${task.id}\` gives it this one's brief and report.`);
    }
    if (sandbox !== undefined && (sandbox.state === "error" || sandbox.state === "cancelled")) {
      return new TaskError(`Task ${task.id}'s sandbox is ${sandbox.state}.`, "sandbox_unavailable", "Start a new task instead.");
    }
    return null;
  }

  /**
   * The bb machine to reuse on the sandbox: the one the plugin knows (a kept
   * machine of a closed task chat), or this task's own from a try cut short.
   * Another one (an orchestrator's) is refused. null: none, attach one.
   */
  private async moveMachine(task: Task): Promise<{ hostId: string; key: string | null; own: boolean } | null> {
    const chat = this.hooks.chat!;
    const found = await chat.findMachine(task.sandboxId!);
    if (found === null) return null;
    const key = await chat.machineKey(found).catch(() => null);
    if (key?.startsWith(`task-${task.id}-m`)) return { hostId: found, key, own: true };
    if (found === this.store.machineForSandbox(task.sandboxId!)) return { hostId: found, key, own: false };
    throw new TaskError(
      `Sandbox ${task.sandboxId} already runs bb for another chat.`,
      "sandbox_runs_bb",
      `Start a new task as a chat instead (\`bb boat task start --chat --context-from ${task.id}\`).`,
    );
  }

  /** For the task's page: can it continue as a chat now, and what the dialog has to say. */
  async continueAsChatStatus(idOrPrefix: string, signal?: AbortSignal): Promise<ChatMoveStatus> {
    const task = this.mustGet(idOrPrefix);
    const settings = await this.settings();
    const trust = this.chatTrust(this.sandboxRepos(task), settings);
    const own = new Set(this.taskRepos(task).map((repo) => repo.toLowerCase()));
    const base = {
      untrusted: !trust.trusted,
      untrustedRepos: trust.untrustedRepos,
      otherRepos: trust.untrustedRepos.filter((repo) => !own.has(repo.toLowerCase())),
      workersBoat: trust.workersBoat,
      hasMachine: false,
      sandboxStopped: false,
      moving: this.moves.has(task.id),
      lastFailure: this.moves.has(task.id) ? null : this.lastMoveFailure(task.id),
    };
    // The page's words: no CLI flags in its fixes.
    const plain = (error: TaskError) => ({ code: error.code, message: error.message, hint: PAGE_MOVE_HINTS[error.code] ?? error.hint ?? null });
    const hidden = this.moveHidden(task);
    if (hidden !== null) return { ...base, offered: false, blocked: plain(hidden) };
    let blocked = this.moveBlockerNow(task) ?? (await this.connectBlocker());
    if (blocked !== null) return { ...base, offered: !MOVE_NEVER.has(blocked.code), blocked: plain(blocked) };
    const sandbox = await this.sandboxProvider(task).findInfo(task.sandboxId!, signal).catch(() => undefined);
    blocked = this.sandboxBlocker(task, sandbox);
    let hasMachine = false;
    if (blocked === null) {
      try {
        hasMachine = (await this.moveMachine(task)) !== null;
      } catch (error) {
        if (error instanceof TaskError) blocked = error;
      }
    }
    return {
      ...base,
      // What won't change on its own (a sandbox the plugin didn't make, another chat's bb, a review in its task's sandbox): no button.
      offered: blocked === null || !MOVE_NEVER.has(blocked.code),
      blocked: blocked === null ? null : plain(blocked),
      hasMachine,
      sandboxStopped: sandbox !== null && sandbox !== undefined && !ACTIVE_STATES.has(sandbox.state),
    };
  }

  /**
   * Move a headless task into a task chat: bb on its sandbox (or the machine
   * already there), the conversation so far in a file outside the repo, and a
   * chat with the same agent in the same checkout. The quick checks throw
   * right away; the rest runs in the background like a launch: the caller
   * waits up to waitMs (or, with waitFor "checks", until the checks that ask
   * boat and bb have passed). Any failure leaves the task headless, with a
   * history note. confirmUntrusted: the repos the user was warned about.
   */
  async continueAsChat(
    idOrPrefix: string,
    options: {
      confirmUntrusted: string[] | null;
      via: "page" | "cli";
      waitMs: number;
      waitFor?: "checks" | "done";
      /** A failure after the caller stopped waiting. */
      onLateFailure?: (message: string) => void;
    },
  ): Promise<{ task: Task; pending: boolean }> {
    let task = this.mustGet(idOrPrefix);
    const settings = await this.settings();
    const now = this.moveBlockerNow(task);
    if (now !== null) throw now;
    // bb comes into a sandbox that's been used: what every task left there counts.
    const trust = this.chatTrust(this.sandboxRepos(task), settings);
    if (!confirmCovers(options.confirmUntrusted, trust)) throw this.untrustedRepoError(trust, "move", options.confirmUntrusted !== null, this.taskRepos(task));
    const connect = await this.connectBlocker();
    if (connect !== null) throw connect;
    // Every await is behind us: check again and take the task in one step.
    task = this.mustGet(task.id);
    const again = this.moveBlockerNow(task);
    if (again !== null) throw again;
    const controller = new AbortController();
    const onUnload = () => controller.abort();
    this.hooks.lifecycle.addEventListener("abort", onUnload, { once: true });
    const release = this.claim(task.sandboxId!);
    const entry = { controller, done: Promise.resolve() as Promise<unknown>, sandboxId: task.sandboxId! };
    this.moves.set(task.id, entry);
    this.store.addEvent(task.id, "chat-move", `Moving to a task chat (${options.via === "page" ? "asked on the Cloud agents page" : "from the CLI"})`);
    this.hooks.changed([task.id]);
    let checked: () => void = () => undefined;
    const checks = new Promise<void>((resolve) => {
      checked = resolve;
    });
    const id = task.id;
    const run = this.runMove(task, trust, options.via, controller.signal, () => checked()).finally(() => {
      release();
      this.hooks.lifecycle.removeEventListener("abort", onUnload);
      if (this.moves.get(id) === entry) this.moves.delete(id);
      this.hooks.changed([id]);
    });
    entry.done = run;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const outcome = await Promise.race([
      run.then(
        (moved) => ({ kind: "done" as const, task: moved }),
        (error: unknown) => ({ kind: "error" as const, error }),
      ),
      ...(options.waitFor === "checks" ? [checks.then(() => ({ kind: "pending" as const }))] : []),
      new Promise<{ kind: "pending" }>((resolve) => {
        timer = setTimeout(() => resolve({ kind: "pending" }), options.waitMs);
      }),
    ]);
    clearTimeout(timer);
    if (outcome.kind === "done") return { task: outcome.task, pending: false };
    if (outcome.kind === "error") throw outcome.error;
    run.catch((error: unknown) => options.onLateFailure?.(clip(errorText(error), 300)));
    return { task: this.store.get(id) ?? task, pending: true };
  }

  private async runMove(initial: Task, trust: ChatTrust, via: "page" | "cli", signal: AbortSignal, checked: () => void): Promise<Task> {
    const chat = this.hooks.chat!;
    const id = initial.id;
    const sandboxId = initial.sandboxId!;
    const conversationId = initial.conversationId!;
    /** A machine this try attached (undone on failure). */
    let attached: { hostId: string; key: string } | null = null;
    /** This task's machine from an earlier try (kept for the next one on failure). */
    let reusedOwn: string | null = null;
    /** A reused machine's key this move protected for its length. */
    let protectedKey: string | null = null;
    let spawnedThread: string | null = null;
    /** Why the move stopped being wanted (null: it still is). */
    const unwanted = (): MoveCancelled | null => {
      if (signal.aborted) return new MoveCancelled(signal.reason === "closed" ? "closed" : "unloaded");
      const current = this.store.get(id);
      if (current === null || current.status === "done" || current.status === "cancelled") return new MoveCancelled("closed");
      if (current.status === "running" || current.status === "starting" || current.promptId !== initial.promptId || current.runner !== "boat") return new MoveCancelled("changed");
      if (initial.claudePaidContinuation === true && (current.claudePaidContinuation !== true || current.claudePaidContinuationRevoked === true)) return new MoveCancelled("changed");
      if (initial.designClaudePreference === true && current.designClaudePreference !== true) return new MoveCancelled("changed");
      return null;
    };
    const stillWanted = () => {
      const why = unwanted();
      if (why !== null) throw why;
    };
    try {
      // 1. Checks that ask boat and bb.
      const sandbox = await this.sandboxProvider(initial).findInfo(sandboxId, signal);
      const gone = this.sandboxBlocker(initial, sandbox);
      if (gone !== null) throw gone;
      await this.hooks.preflight?.({ agent: initial.provider, runner: "chat", environment: initial.environment, newSandbox: false, ...(this.sandboxProvider(initial).id === DEFAULT_PROVIDER_ID ? {} : { provider: this.sandboxProvider(initial).id }) });
      const machine = await this.moveMachine(initial);
      let hostId = machine?.hostId ?? null;
      if (machine?.own) {
        reusedOwn = machine.hostId;
      } else if (machine !== null && machine.key !== null && (await chat.protectSandbox(machine.key, sandboxId))) {
        protectedKey = machine.key;
      }
      stillWanted();
      checked();

      // 2. Bring the sandbox up and keep it up, and make sure the headless turn is over.
      if (!ACTIVE_STATES.has(sandbox!.state)) {
        if (hostId !== null) {
          await chat.resumeMachine(hostId);
          this.suspendedHosts.delete(hostId);
          await this.waitForSandbox(sandboxId, signal);
        } else {
          await this.ensureRunning(sandboxId, signal);
        }
        this.store.resetPreviewHealthForSandbox(sandboxId);
      }
      await this.extendSandbox(sandboxId, signal);
      const conversation = (await this.sandboxProvider(initial).conversations(sandboxId, signal)).find((entry) => entry.id === conversationId);
      const events = await this.sandboxProvider(initial).events(sandboxId, conversationId, signal);
      const turn = promptStatus(events, initial.promptId);
      // A turn cut off by a stopped sandbox stays unfinished in boat's log: it's over once boat doesn't run it.
      const cutOff = initial.status === "idle" && (initial.error ?? "").startsWith(CUT_OFF_ERROR);
      if (conversation?.running === true || (turn !== null && !TERMINAL_PROMPT.has(turn) && !cutOff)) {
        throw new TaskError(
          "The headless conversation is still running in boat.",
          "task_running",
          `Try again once its turn ends; \`bb boat task interrupt ${id}\` stops it.`,
        );
      }
      if (initial.delivery === "pr" && initial.repo !== null) await this.assertGithubLogin(initial, { signal });
      stillWanted();

      // 3. The conversation so far.
      const rendered = renderBoatTranscript(events, {
        taskId: id,
        title: initial.title,
        provider: initial.provider,
        model: initial.model,
        at: new Date().toISOString(),
        expectedTurns: initial.turns,
      });

      // 4. bb on the sandbox.
      if (hostId === null) {
        this.store.addEvent(id, "machine", "Installing bb on the sandbox (about a minute)");
        this.hooks.changed([id]);
        // From here on its files may be on the sandbox, whatever happens next.
        this.store.addEvent(id, "bb-installed", sandboxId);
        try {
          attached = await chat.attachMachine({ taskId: id, sandboxId, keepSandbox: true, signal, ...this.machineProviderFor(initial) });
        } catch (error) {
          // An attach cut short may still have made the machine.
          const left = await chat.findMachine(sandboxId).catch(() => null);
          const key = left === null ? null : await chat.machineKey(left).catch(() => null);
          if (left !== null && key?.startsWith(`task-${id}-m`)) attached = { hostId: left, key };
          throw error;
        }
        hostId = attached.hostId;
        this.store.addEvent(id, "machine", `The sandbox is bb machine ${hostId}`);
      } else {
        this.store.addEvent(id, "machine", `bb already runs on the sandbox (machine ${hostId})`);
      }
      this.suspendedHosts.delete(hostId);
      this.hooks.changed([id]);
      stillWanted();

      // 5. The transcript, outside every checkout (never in history, logs or errors).
      const path = transcriptPath(id);
      await chat.writeFile(hostId, path, rendered.text);
      this.store.addEvent(
        id,
        "transcript",
        `Wrote the headless conversation (${rendered.turns} ${rendered.turns === 1 ? "turn" : "turns"}) to ${path} for the chat${rendered.cut > 0 ? `; ${rendered.cut} earlier ${rendered.cut === 1 ? "turn" : "turns"} left out` : ""}`,
      );
      stillWanted();

      // 6. The first message: brief, workspace, rules, latest report, and where the conversation is.
      const settings = await this.settings();
      const choice = chatChoiceFromBoat(initial.provider, initial.model, initial.reasoningEffort, initial.tier, settings.modelTiers);
      const effort = agentEffort("chat", initial.provider, choice.effort);
      const standing = this.standingInstructions(initial, settings);
      const prompt = composeHandoverPrompt({
        taskId: id,
        role: initial.role,
        title: initial.title,
        brief: initial.brief,
        workspace: this.handoverWorkspace(initial, settings.extraProtectedBranches),
        fromProvider: initial.provider,
        fromThreadId: null,
        why: "from-boat",
        message: null,
        tier: initial.tier,
        provider: initial.provider,
        effort,
        evidence: this.hasEvidence(id),
        transcriptPath: path,
        latestReport: initial.result ? clipResult(initial.result, 8_000) : null,
        extraInstructions: standing,
        sandboxLine: this.sizes.lineFor(initial, "chat"),
      });

      // 7. The chat, in the task's checkout on the machine.
      await this.assertScopedClaudeCurrent(initial, signal);
      if (initial.designClaudePreference && !initial.claudePaidContinuation) await this.assertSubscriptionRoom(initial.provider, { settings: { ...settings, avoidExtraUsage: true }, signal, runner: "chat", projectId: initial.boatProject, repo: initial.repo });
      stillWanted();
      const spawned = await this.spawnTaskChat(
        {
          taskId: id,
          title: this.chatTitle(initial),
          prompt,
          provider: initial.provider,
          model: choice.model,
          effort,
          parentThreadId: this.parentChat(initial),
          projectId: initial.projectId,
          where: { kind: "machine", hostId, path: initial.repoPath },
        },
        stillWanted,
        signal,
      );
      spawnedThread = spawned.threadId;

      // 8. Switch the task, only if nothing else happened to it meanwhile.
      stillWanted();
      const moved = this.store.transition(
        id,
        ["idle", "failed"],
        {
          runner: "chat",
          status: "running",
          hostId,
          threadId: spawned.threadId,
          environmentId: spawned.environmentId ?? null,
          promptId: chatTurnMarker(),
          model: choice.model,
          reasoningEffort: effort,
          turns: initial.turns + 1,
          error: null,
          finishedAt: null,
          notifiedAt: null,
        },
        { promptId: initial.promptId },
      );
      if (moved === null) throw unwanted() ?? new MoveCancelled("changed");

      // 9. Record it; the chat runs the read-up turn now (an approval waits for its end).
      this.holdApproval(moved);
      this.store.addEvent(id, "chat", spawned.threadId);
      this.recordChat(id, spawned.threadId, initial.provider, choice.model, effort);
      if (!trust.trusted) {
        this.store.addEvent(id, "trust-confirmed", `${trustText(trust)}; moved to a task chat after the warning on the task's page (its sandbox can reach this bb).`);
      }
      if (choice.note !== null) this.store.addEvent(id, "model", choice.note);
      this.store.addEvent(
        id,
        "moved-to-chat",
        `Moved to the task chat @thread:${spawned.threadId} (${initial.provider} · ${modelLine(initial.tier, choice.model, effort, null)}). The headless conversation stops here; follow-ups go to the chat.`,
      );
      this.settling.delete(id);
      this.chatTurnSeen.delete(id);
      // Two agents never share the checkout: stop the headless one if anything restarted it.
      const still = (await this.sandboxProvider(initial).conversations(sandboxId).catch(() => [])).find((entry) => entry.id === conversationId);
      if (still?.running) await this.sandboxProvider(initial).interrupt(sandboxId, conversationId).catch(() => undefined);
      // From now on, removing the machine deletes the sandbox like any task chat's.
      const settle = attached?.key ?? (reusedOwn !== null ? machine?.key : null) ?? protectedKey;
      if (settle) await chat.settleMachine(settle).catch((error) => this.hooks.log.warn(`settle ${settle}: ${errorText(error)}`));
      void via;
      this.hooks.changed([id]);
      return moved;
    } catch (error) {
      if (spawnedThread !== null) {
        await chat.stop(spawnedThread).catch(() => undefined);
        await chat.archive(spawnedThread).catch(() => undefined);
      }
      let undo = "";
      let detached: string | null = null;
      if (attached !== null) {
        try {
          await chat.detachMachine(attached.hostId, attached.key);
          detached = attached.hostId;
          undo = " The bb machine was removed again; the sandbox and its work stay.";
        } catch (detachError) {
          this.hooks.log.warn(`detach ${attached.hostId}: ${errorText(detachError)}`);
          undo = ` bb is still on the sandbox (machine ${attached.hostId}); the next try reuses it.`;
        }
      } else if (reusedOwn !== null) {
        undo = ` bb is still on the sandbox (machine ${reusedOwn}); the next try reuses it.`;
      }
      if (protectedKey !== null) await chat.settleMachine(protectedKey).catch(() => undefined);
      // The task stays headless: it needs no project source for its checkout.
      if (detached !== null) await this.dropMachineSources(detached);
      await this.releaseTaskSources({ id, hostId: null });
      // An abort (a close, an unload) can surface as any error from the step it cut short.
      const cancelled = error instanceof MoveCancelled ? error : signal.aborted ? unwanted() : null;
      const reason = cancelled !== null ? cancelled.message : clip(errorText(error), 300);
      this.store.addEvent(id, "chat-move-failed", `Couldn't continue as a chat: ${reason.replace(/\.?$/, ".")} The task stays headless.${undo}`);
      this.hooks.changed([id]);
      if (cancelled !== null) {
        throw new TaskError(`Task ${id} ${cancelled.why === "closed" ? "was closed" : "changed"} while it was moving to a chat.`, "task_changed", "Nothing moved; try again.");
      }
      throw error;
    }
  }

  /** Keep a sandbox from stopping during a move (boat's auto-stop); never fatal. */
  private async extendSandbox(sandboxId: string, signal: AbortSignal): Promise<void> {
    try {
      const sandboxProvider = this.sandboxProvider(sandboxId);
      const limits = await sandboxProvider.capacity(signal).catch(() => null);
      await sandboxProvider.extend(sandboxId, ttlSeconds(await this.settings(), limits), signal);
    } catch (error) {
      this.hooks.log.warn(`extend ${sandboxId}: ${errorText(error)}`);
    }
  }

  /** A move cut short (a restart) may have left this task's machine on its sandbox: bb forgets it, the sandbox stays. */
  private async detachLeftoverMachine(task: Task): Promise<string | null> {
    if (this.hooks.chat === undefined || task.sandboxId === null || this.store.latestEvent(task.id, "chat-move") === null) return null;
    const hostId = await this.hooks.chat.findMachine(task.sandboxId).catch(() => null);
    if (hostId === null) return null;
    const key = await this.hooks.chat.machineKey(hostId).catch(() => null);
    if (!key?.startsWith(`task-${task.id}-m`)) return null;
    try {
      await this.hooks.chat.detachMachine(hostId, key);
      await this.dropMachineSources(hostId);
      return hostId;
    } catch (error) {
      this.hooks.log.warn(`detach ${hostId}: ${errorText(error)}`);
      return null;
    }
  }

  /** Moves bb restarted in the middle of: undo what's left and say so (once per move). */
  private async reconcileMoves(open: readonly Task[]): Promise<string[]> {
    const changed: string[] = [];
    for (const task of open) {
      if (task.runner !== "boat" || this.moves.has(task.id) || this.store.latestEvent(task.id, "chat-move") === null) continue;
      const last = this.store
        .events(task.id, 200)
        .filter((event) => event.kind === "chat-move" || event.kind === "chat-move-failed" || event.kind === "moved-to-chat")
        .at(-1);
      if (last?.kind !== "chat-move") continue;
      const detached = await this.detachLeftoverMachine(task);
      this.store.addEvent(
        task.id,
        "chat-move-failed",
        `Couldn't continue as a chat: bb restarted during the move. The task stays headless.${detached ? " The bb machine was removed again; the sandbox and its work stay." : ""}`,
      );
      changed.push(task.id);
    }
    return changed;
  }

  // -------------------------------------------------------------------------
  // Previews

  private lastRetentionCheck = 0;
  /** When the sweep last looked for project sources nothing needs (0: not since the start). */
  private lastSourceSweep = 0;

  /**
   * boat deletes a stopped sandbox's data after 14 days (a provider's
   * retentionAfterStopSeconds; none: nothing to warn of). Unshipped work
   * exists only there: 4 days before, ask the user (once) on the overview.
   */
  private async warnBeforeRetention(open: Task[], now: number): Promise<void> {
    const candidates = open.filter(
      (task) =>
        task.delivery === "push" && task.role !== "review" && task.sandboxId !== null && task.turns > 0 && task.unshipped !== 0 && !this.shippedSinceLastTurn(task) &&
        this.sandboxProvider(task).caps.retentionAfterStopSeconds !== null,
    );
    if (candidates.length === 0) return;
    const listed = await this.listSandboxes({ all: true, signal: this.hooks.lifecycle });
    const sandboxes = new Map(listed.sandboxes.map((sandbox) => [sandbox.id, sandbox]));
    const unlisted = new Set(listed.failed.map((entry) => entry.provider));
    for (const task of candidates) {
      const sandbox = sandboxes.get(task.sandboxId!);
      if (sandbox === undefined) await this.noteSandboxGone(task, unlisted);
      const stoppedAt = sandbox?.stoppedAt ? Date.parse(sandbox.stoppedAt) : NaN;
      const retentionMs = (this.sandboxProvider(task).caps.retentionAfterStopSeconds ?? 0) * 1000;
      if (sandbox === undefined || sandbox.state !== "stopped" || !Number.isFinite(stoppedAt) || now - stoppedAt < retentionMs - 4 * 24 * 3_600_000) continue;
      if (this.store.latestEvent(task.id, "retention-warning") !== null) continue;
      const left = Math.max(0, Math.ceil((stoppedAt + retentionMs - now) / (24 * 3_600_000)));
      this.store.addEvent(task.id, "retention-warning", `Its sandbox has been stopped since ${sandbox.stoppedAt}; boat deletes it in about ${left} days`);
      this.store.addDecision({
        orchestratorThreadId: task.orchestratorThreadId,
        question: `"${task.title}" hasn't shipped, and boat deletes its stopped sandbox in about ${left} day${left === 1 ? "" : "s"}. Ship it, or let it go?`,
        recommendation: "Wake its preview to look once more, then ship it or close it.",
        options: ["Ship it", "Let it go"],
        taskIds: [task.id],
      });
      this.hooks.changed([task.id]);
    }
  }

  /**
   * A task warned before retention whose stopped sandbox boat has since
   * deleted: its "Ship it, or let it go?" has nothing left to ship (Team
   * retires it: src/team/relevance.ts). Only a sandbox its provider listed
   * without it and then answered for with a real 404 counts; any other
   * failure waits for the next check. Once per task and sandbox.
   */
  private async noteSandboxGone(task: Task, unlisted: ReadonlySet<string>): Promise<void> {
    const sandboxId = task.sandboxId;
    if (sandboxId === null || this.store.latestEvent(task.id, "retention-warning") === null || this.sandboxGone(task)) return;
    const provider = this.sandboxProvider(task);
    if (unlisted.has(provider.id)) return;
    try {
      if ((await provider.findInfo(sandboxId, this.hooks.lifecycle)) !== null) return;
    } catch (error) {
      this.hooks.log.warn(`retention check: info ${sandboxId}: ${errorText(error)}`);
      return;
    }
    this.store.addEvent(task.id, "sandbox-gone", `boat deleted its stopped sandbox ${sandboxId}`);
    this.hooks.changed([task.id]);
  }

  /**
   * Its sandbox is gone, as Harbormaster recorded it: boat deleted it after
   * it stood stopped (noteSandboxGone), or Harbormaster deleted it itself.
   */
  sandboxGone(task: Task): boolean {
    if (task.sandboxId === null) return false;
    const gone = this.store.latestEvent(task.id, "sandbox-gone");
    if (gone !== null && gone.text.endsWith(` ${task.sandboxId}`)) return true;
    return this.store.latestEvent(task.id, "sandbox")?.text === `Deleted sandbox ${task.sandboxId}`;
  }

  /** Tasks whose reported preview is being hosted: their notice waits for the link. */
  private readonly hostingPreviews = new Set<string>();

  /** Host the preview a turn reported; never fails the turn. */
  private async hostReportedPreview(task: Task, text: string): Promise<void> {
    if (task.role === "review" || task.sandboxId === null) return;
    const spec = parsePreview(text);
    if (spec === null) return;
    // Synchronously, before the first await: no notice can go out without the link.
    this.hostingPreviews.add(task.id);
    try {
      const hosted = await this.sandboxProvider(task).host(task.sandboxId, spec.port, task.title, this.hooks.lifecycle);
      let health = await this.checkPreviewLink(previewLink(hosted.url, spec.path), true);
      // The worker's server didn't survive its turn, or blocks boat's host name: start it again once.
      if ((health === "down" || health === "blocked") && spec.command !== null && task.repoPath !== null) {
        await this.startPreviewServer(task.sandboxId, task.repoPath, spec.port, spec.command);
        health = await this.waitForPreview(previewLink(hosted.url, spec.path), 20_000);
      }
      // Closed meanwhile: don't bring a preview of a deleted sandbox back.
      const current = this.store.get(task.id);
      if (current === null || current.status === "done" || current.status === "cancelled") return;
      const preview = this.store.upsertPreview({
        taskId: task.id,
        sandboxId: task.sandboxId,
        port: spec.port,
        path: spec.path,
        command: spec.command,
        url: hosted.url,
        title: task.title,
        health,
      });
      this.store.addEvent(
        task.id,
        "preview",
        `Preview ${preview.id} on port ${spec.port}${
          health === "down"
            ? " (the server isn't answering; Wake restarts it)"
            : health === "blocked"
              ? " (the dev server blocks the preview's host name; the task's agent should allow .on.boat.dev)"
              : ""
        }`,
      );
    } catch (error) {
      this.hooks.log.warn(`preview ${task.id}: ${errorText(error)}`);
      this.store.addEvent(task.id, "preview", `Couldn't host the preview on port ${spec.port}: ${clip(errorText(error), 300)}`);
    } finally {
      this.hostingPreviews.delete(task.id);
      // The notice that waited for the link.
      void this.deliverPending().catch(() => undefined);
    }
  }

  private checkPreviewLink(link: string, sandboxActive = false): Promise<PreviewHealth> {
    return this.hooks.checkPreview ? this.hooks.checkPreview(link) : checkPreview(link, undefined, undefined, { sandboxActive });
  }

  private async waitForPreview(link: string, timeoutMs: number): Promise<PreviewHealth> {
    const deadline = Date.now() + timeoutMs;
    let health: PreviewHealth = "unknown";
    for (;;) {
      health = await this.checkPreviewLink(link);
      if (health === "up" || Date.now() >= deadline || this.hooks.lifecycle.aborted) return health;
      await delay(2_500, this.hooks.lifecycle).catch(() => undefined);
    }
  }

  /**
   * (Re)start a preview server: free its port (a stuck or host-blocking
   * server), allow boat's preview host names for Vite-style dev servers, and
   * run the worker's command from the checkout, detached.
   */
  private async startPreviewServer(sandboxId: string, repoPath: string, port: number, command: string): Promise<void> {
    await this.sandboxProvider(sandboxId).execDetached(sandboxId, previewStartScript(repoPath, port, command), this.hooks.lifecycle);
  }

  /** Previews with their state; refreshes stale checks of live ones. */
  async previews(filter: { taskId?: string; orchestratorThreadId?: string | null; includeExpired?: boolean } = {}): Promise<PreviewView[]> {
    const rows = this.store.previews(filter);
    if (rows.length === 0) return [];
    const sandboxes = new Map<string, Sandbox>();
    let known = false;
    let unlisted = new Set<string>();
    try {
      // --all: stopped sandboxes too (their previews are sleeping, not gone). A provider
      // that can't be read leaves its sandboxes unknown, never gone.
      const listed = await this.listSandboxes({ all: true, signal: this.hooks.lifecycle });
      for (const sandbox of listed.sandboxes) sandboxes.set(sandbox.id, sandbox);
      for (const { provider, error } of listed.failed) this.hooks.log.warn(`previews: ${provider}: ${error}`);
      unlisted = new Set(listed.failed.map((entry) => entry.provider));
      known = true;
    } catch (error) {
      this.hooks.log.warn(`previews: ${errorText(error)}`);
    }
    // A sandbox missing from the list is gone only if boat says so (404).
    const lookup = new Map<string, Sandbox | null | undefined>();
    for (const preview of rows) {
      if (lookup.has(preview.sandboxId)) continue;
      if (!known || unlisted.has(this.sandboxProvider(preview.sandboxId).id)) lookup.set(preview.sandboxId, undefined);
      else if (sandboxes.has(preview.sandboxId)) lookup.set(preview.sandboxId, sandboxes.get(preview.sandboxId));
      else if (preview.expiredAt !== null) lookup.set(preview.sandboxId, null);
      else lookup.set(preview.sandboxId, await this.sandboxProvider(preview.sandboxId).findInfo(preview.sandboxId, this.hooks.lifecycle).catch(() => undefined));
    }
    const view = (preview: Preview) => previewView(preview, this.store.get(preview.taskId), lookup.get(preview.sandboxId));
    const views = rows.map(view);
    // Re-check links on running sandboxes (at most once a minute each), down ones too.
    const stale = views.filter((entry) => {
      const sandbox = lookup.get(entry.preview.sandboxId);
      const active = sandbox !== null && sandbox !== undefined && ACTIVE_STATES.has(sandbox.state);
      return active && entry.preview.expiredAt === null && Date.now() - Date.parse(entry.preview.checkedAt ?? "") > 60_000;
    });
    await Promise.all(
      stale.map(async (entry) => {
        const health = await this.checkPreviewLink(entry.link, true);
        if (health !== "unknown") this.store.setPreviewHealth(entry.preview.id, health);
      }),
    );
    if (stale.length === 0) return views;
    return this.store.previews(filter).map(view);
  }

  /** Resume a sandbox: through bb when it's a bb machine (kept ones of closed tasks too), else boat. */
  private async resumeSandbox(sandboxId: string, signal?: AbortSignal): Promise<Sandbox> {
    const hostId = this.hooks.chat === undefined ? null : this.store.machineForSandbox(sandboxId);
    let sandbox: Sandbox;
    if (hostId !== null) {
      await this.hooks.chat!.resumeMachine(hostId);
      this.suspendedHosts.delete(hostId);
      sandbox = await this.waitForSandbox(sandboxId, signal);
    } else {
      sandbox = await this.ensureRunning(sandboxId, signal);
    }
    this.store.resetPreviewHealthForSandbox(sandboxId);
    this.observedSandboxStates.set(sandboxId, sandbox.state);
    return sandbox;
  }

  /** Stop a sandbox: bb suspends its machine when it's one, else boat stops it. */
  private async suspendSandbox(sandboxId: string, signal?: AbortSignal): Promise<void> {
    const hostId = this.hooks.chat === undefined ? null : this.store.machineForSandbox(sandboxId);
    if (hostId !== null) {
      await this.hooks.chat!.suspendMachine(hostId);
      this.suspendedHosts.add(hostId);
    } else {
      await this.trimBeforeStop(sandboxId, signal);
      await this.sandboxProvider(sandboxId).stop(sandboxId, signal);
    }
    this.observedSandboxStates.set(sandboxId, "stopped");
  }

  private mustGetPreview(id: string): { preview: Preview; task: Task } {
    const preview = this.store.preview(id.trim());
    if (preview === null) throw new TaskError(`No preview "${id}".`, "preview_not_found", "Run `bb boat preview list` to see them.");
    const task = this.store.get(preview.taskId);
    if (task === null) throw new TaskError(`Preview ${id}'s task is gone.`, "preview_not_found");
    return { preview, task };
  }

  /**
   * Bring a preview back: resume its sandbox, restart the server if nothing
   * answers, host the port again (the same link), and check it.
   */
  async wakePreview(id: string, signal?: AbortSignal): Promise<PreviewView> {
    const { preview, task } = this.mustGetPreview(id);
    if (preview.expiredAt !== null) throw new TaskError(`Preview ${preview.id} expired: its sandbox is gone.`, "preview_expired", "Ask for a new preview in a new task.");
    if (this.claims.has(preview.sandboxId)) throw new TaskError("That sandbox is in use right now.", "sandbox_busy", "Try again in a moment.");
    // Held for the whole wake: no idle stop or room-making stop in between.
    const release = this.claim(preview.sandboxId);
    try {
      const sandbox = await this.sandboxProvider(preview.sandboxId).findInfo(preview.sandboxId, signal);
      if (sandbox === null) {
        this.store.expirePreviewsForSandbox(preview.sandboxId);
        throw new TaskError(`Preview ${preview.id}'s sandbox is gone.`, "preview_expired");
      }
      if (!ACTIVE_STATES.has(sandbox.state)) await this.resumeSandbox(preview.sandboxId, signal);
      const link = () => previewLink(this.store.preview(preview.id)!.url, preview.path);
      let health = await this.checkPreviewLink(link(), true);
      if (health !== "up" && preview.command !== null && task.repoPath !== null) {
        await this.startPreviewServer(preview.sandboxId, task.repoPath, preview.port, preview.command);
      }
      const hosted = await this.sandboxProvider(preview.sandboxId).host(preview.sandboxId, preview.port, preview.title, signal);
      if (health !== "up") health = await this.waitForPreview(previewLink(hosted.url, preview.path), 45_000);
      this.store.setPreviewHealth(preview.id, health, hosted.url);
      this.store.addEvent(task.id, "preview", `Woke preview ${preview.id}${health === "up" ? "" : " (the server isn't answering yet)"}`);
      // The idle timer starts again from the wake.
      this.store.update(task.id, {});
      this.hooks.changed([task.id]);
      return previewView(this.store.preview(preview.id)!, task, await this.sandboxProvider(preview.sandboxId).findInfo(preview.sandboxId, signal));
    } finally {
      release();
    }
  }

  private async waitForSandbox(sandboxId: string, signal?: AbortSignal): Promise<Sandbox> {
    const deadline = Date.now() + TRANSITION_WAIT_MS;
    for (;;) {
      const sandbox = await this.sandboxProvider(sandboxId).findInfo(sandboxId, signal);
      if (sandbox === null) throw new TaskError(`Sandbox ${sandboxId} no longer exists.`, "sandbox_gone");
      if (ACTIVE_STATES.has(sandbox.state)) return sandbox;
      if (Date.now() >= deadline || signal?.aborted) throw new TaskError(`Sandbox ${sandboxId} is still ${sandbox.state}.`, "sandbox_unavailable");
      await delay(3_000, signal);
    }
  }

  /**
   * Keep a preview's sandbox on longer (boat's auto-stop), within the plan's
   * cap. `hours`: what it was set to.
   */
  async extendPreview(id: string, hours: number, signal?: AbortSignal): Promise<PreviewView & { hours: number }> {
    const { preview, task } = this.mustGetPreview(id);
    if (!Number.isFinite(hours) || hours <= 0 || hours > 24) throw new TaskError("Extend by 1 to 24 hours.", "invalid_value");
    this.sizes.assertSandboxNotResizing(preview.sandboxId); // sizes
    const sandboxProvider = this.sandboxProvider(preview.sandboxId);
    const limits = await sandboxProvider.capacity(signal).catch(() => null);
    const wanted = Math.round(Math.min(hours, limits?.autoStopCapHours ?? hours) * 3600);
    // Over the plan's cap, the provider sets the cap it names instead.
    const { ttlSeconds: ttl } = await sandboxProvider.extend(preview.sandboxId, wanted, signal);
    const set = Math.round((ttl / 3600) * 100) / 100;
    const capped = set < hours ? ` (your plan's auto-stop cap)` : "";
    this.store.addEvent(task.id, "preview", `Extended preview ${preview.id}'s sandbox to ${set} more ${set === 1 ? "hour" : "hours"}${capped}`);
    this.hooks.changed([task.id]);
    return { ...previewView(preview, task, await sandboxProvider.findInfo(preview.sandboxId, signal)), hours: set };
  }

  /** Stop a preview's sandbox (Wake brings it back; the link stays the same). */
  async stopPreview(id: string, signal?: AbortSignal): Promise<PreviewView> {
    const { preview, task } = this.mustGetPreview(id);
    const others = this.store.liveSandboxTasks(preview.sandboxId).filter((entry) => entry.id !== task.id && (entry.status === "running" || entry.status === "starting"));
    if (others.length > 0) {
      throw new TaskError(`Another task (${others[0]!.id}) is working in that sandbox.`, "sandbox_busy", "Stop it once that turn is over.");
    }
    if (task.status === "running" || task.status === "starting") {
      throw new TaskError(`Task ${task.id} is still working in that sandbox.`, "task_running");
    }
    if (this.claims.has(preview.sandboxId)) throw new TaskError("That sandbox is in use right now (a ship or a follow-up).", "sandbox_busy", "Try again once it's done.");
    await this.suspendSandbox(preview.sandboxId, signal);
    this.store.setPreviewHealth(preview.id, "unknown");
    this.store.addEvent(task.id, "preview", `Stopped preview ${preview.id}'s sandbox`);
    this.hooks.changed([task.id]);
    return previewView(this.store.preview(preview.id)!, task, await this.sandboxProvider(preview.sandboxId).findInfo(preview.sandboxId, signal));
  }

  /** The task's newest preview link that isn't expired (for cards and notices). */
  previewLinkFor(taskId: string): string | null {
    const preview = this.store.previews({ taskId })[0];
    return preview ? previewLink(preview.url, preview.path) : null;
  }

  /** The preview line of a notice: the link, and what's wrong with it if anything. */
  previewNoticeFor(taskId: string): string | null {
    const preview = this.store.previews({ taskId })[0];
    if (!preview) return null;
    const link = previewLink(preview.url, preview.path);
    if (preview.health === "down") return `${link} (not answering; \`boat_preview\` wake ${preview.id} restarts it)`;
    if (preview.health === "blocked") return `${link} (the dev server blocks the preview's host name; \`boat_preview\` wake ${preview.id} restarts it allowing .on.boat.dev, or ask the task's agent to)`;
    return link;
  }

  /** A sandbox with a live preview whose task waits on the user isn't stopped as idle. */
  private hasLivePreview(sandboxId: string): boolean {
    return this.store
      .previews()
      .some((preview) => preview.sandboxId === sandboxId && preview.health === "up" && this.store.get(preview.taskId)?.status === "idle");
  }

  // -------------------------------------------------------------------------
  // Shipping (projects that land on the base branch after the user approves)

  /** The work was shipped after its last turn (nothing new since). Team reads it too. */
  shippedSinceLastTurn(task: Task): boolean {
    // A turn running now may be making new commits.
    if (task.finishedAt === null || task.status === "running" || task.status === "starting") return false;
    const shipped = this.store.latestEvent(task.id, "shipped");
    return shipped !== null && shipped.at >= task.finishedAt;
  }

  /**
   * Each repo's head in the task's sandbox, read by the plugin; null when it
   * has no sandbox or checkout, or the read fails. Read-only (headsScript);
   * `tree` also reads whether each checkout is clean (HeadRead.dirty).
   */
  async readHeads(task: Task, signal?: AbortSignal, options: { fetch?: boolean; tree?: boolean } = {}): Promise<HeadRead[] | null> {
    const targets = this.shipTargets(task);
    if (task.sandboxId === null || targets.length === 0) return null;
    try {
      const result = await this.sandboxProvider(task).exec(task.sandboxId, headsScript(targets, options), { timeoutMs: options.fetch ? 90_000 : 30_000, signal });
      return result.exitCode === 0 ? parseHeads(result.stdout, targets) : null;
    } catch (error) {
      this.hooks.log.warn(`read heads ${task.id}: ${errorText(error)}`);
      return null;
    }
  }

  /**
   * One wake per sandbox at a time: tasks can share a sandbox (a Mac with a
   * checkout per task), and two confirms can open at once. Only the wake is
   * shared; every read of heads is the task's own.
   */
  private readonly sandboxWakes = new Map<string, Promise<boolean>>();
  /** How many wakes went through per sandbox, so a read can tell another caller woke it meanwhile. */
  private readonly sandboxWakeCounts = new Map<string, number>();
  /** One read per task and checkout at a time (two surfaces can open the same confirm). */
  private readonly awakeReads = new Map<string, Promise<HeadsRead>>();
  /**
   * readHeads for the owner's confirm (Team's ship confirm): when the read
   * fails because the sandbox is stopped, resume it, as a ship would, and read
   * once more. Never more than one resume per call, and one at a time per
   * sandbox. The heads are always this task's own: keyed by the task and its
   * checkouts, never shared with another task on the same sandbox.
   * `stopped`: it was stopped; `woke`: a resume went through.
   */
  readHeadsAwake(task: Task, signal?: AbortSignal): Promise<HeadsRead> {
    const key = JSON.stringify([task.id, task.sandboxId, this.shipTargets(task).map((target) => target.path)]);
    const running = this.awakeReads.get(key);
    if (running) return running;
    const read = (async (): Promise<HeadsRead> => {
      const sandboxId = task.sandboxId;
      const wakesBefore = sandboxId === null ? 0 : (this.sandboxWakeCounts.get(sandboxId) ?? 0);
      const first = await this.readHeads(task, signal);
      if (first !== null || sandboxId === null) return { heads: first, stopped: false, woke: false };
      // Another confirm is waking this sandbox, or woke it while this read ran: read after it.
      const joined = this.sandboxWakes.get(sandboxId);
      if (joined || (this.sandboxWakeCounts.get(sandboxId) ?? 0) !== wakesBefore) {
        if (joined && !(await joined)) return { heads: null, stopped: true, woke: false };
        return { heads: await this.readHeads(task, signal), stopped: true, woke: true };
      }
      const sandbox = await this.sandboxProvider(task).findInfo(sandboxId, signal).catch(() => null);
      if (sandbox === null || ACTIVE_STATES.has(sandbox.state)) return { heads: null, stopped: false, woke: false };
      if (!(await this.wakeToRead(sandboxId, task.id, signal))) return { heads: null, stopped: true, woke: false };
      return { heads: await this.readHeads(task, signal), stopped: true, woke: true };
    })().finally(() => this.awakeReads.delete(key));
    this.awakeReads.set(key, read);
    return read;
  }
  /** Resume a stopped sandbox for a read, once at a time per sandbox: true when it came back. */
  private wakeToRead(sandboxId: string, taskId: string, signal?: AbortSignal): Promise<boolean> {
    const running = this.sandboxWakes.get(sandboxId);
    if (running) return running;
    const wake = this.resumeSandbox(sandboxId, signal)
      .then(
        () => {
          this.sandboxWakeCounts.set(sandboxId, (this.sandboxWakeCounts.get(sandboxId) ?? 0) + 1);
          return true;
        },
        (error: unknown) => {
          this.hooks.log.warn(`wake ${taskId} to read its heads: ${errorText(error)}`);
          return false;
        },
      )
      .finally(() => this.sandboxWakes.delete(sandboxId));
    this.sandboxWakes.set(sandboxId, wake);
    return wake;
  }

  /** The task's checkouts, for its archive: its repo, then each extra repo with a folder. */
  private archiveTargets(task: Task): ArchiveTarget[] {
    if (task.repoPath === null) return [];
    return [
      { path: task.repoPath, repo: task.repo },
      ...task.extraRepos.filter((extra): extra is typeof extra & { path: string } => typeof extra.path === "string").map((extra) => ({ path: extra.path, repo: extra.repo || null })),
    ];
  }

  /**
   * The task's sandbox, awake, for its archive: the sandbox, or why not (a
   * fixed code). `expected`: the one it was archived in; any other is
   * "sandbox-changed".
   */
  private async archiveSandbox(task: Task, signal?: AbortSignal, expected?: ArchiveSandbox): Promise<{ sandboxId: string; createdAt: string | null } | ArchiveFailure> {
    const sandboxId = task.sandboxId;
    if (sandboxId === null) return expected ? "sandbox-changed" : "no-checkout";
    if (expected && sandboxId !== expected.id) return "sandbox-changed";
    const sandbox = await this.sandboxProvider(task).findInfo(sandboxId, signal).catch(() => undefined);
    if (sandbox === undefined) return "sandbox-unreachable";
    if (sandbox === null) return "sandbox-gone";
    if (sandbox.id !== sandboxId || (expected && sandbox.createdAt !== expected.createdAt)) return "sandbox-changed";
    if (!ACTIVE_STATES.has(sandbox.state) && !(await this.wakeToRead(sandboxId, task.id, signal))) return "sandbox-asleep";
    return { sandboxId, createdAt: sandbox.createdAt };
  }

  /**
   * Clear all's archive of a task's work (src/archive-work.ts): wake its
   * stopped sandbox (one wake at a time per sandbox, as a confirm's read
   * does), then bundle every checkout's local refs, HEAD and stash entries
   * there, as a private git bundle copied to the plugin's data folder and
   * checked here. Never pushed anywhere. The sandbox is held meanwhile, so
   * nothing stops it halfway. Fails closed: a dirty tree, a missing
   * checkout, no origin or no access to it, a sandbox that doesn't wake, a
   * bundle or copy that doesn't check out keeps the task, never lets it go.
   * Failures are fixed codes (the log gets the code, never git's words).
   */
  async archiveWork(taskId: string, signal?: AbortSignal): Promise<ArchivedWork> {
    const task = this.mustGet(taskId);
    const targets = this.archiveTargets(task);
    const failed = (code: ArchiveFailure) => {
      this.hooks.log.warn(`archive ${task.id}: ${code}`);
      return archiveFailed(code);
    };
    if (targets.length === 0) return failed("no-checkout");
    if (!this.hooks.archiveDir) return failed("no-archive-storage");
    const sandbox = await this.archiveSandbox(task, signal);
    if (typeof sandbox === "string") return failed(sandbox);
    const provider = this.sandboxProvider(task);
    const release = this.claim(sandbox.sandboxId);
    try {
      const outcome = await archiveTask({
        taskId: task.id,
        targets,
        dir: this.hooks.archiveDir,
        exec: async (script, timeoutMs) => {
          const result = await provider.exec(sandbox.sandboxId, script, { timeoutMs, signal });
          return { stdout: result.stdout, exitCode: result.exitCode };
        },
      });
      if (!outcome.ok) return failed(outcome.code);
      return { ...outcome, sandbox: { id: sandbox.sandboxId, createdAt: sandbox.createdAt } };
    } finally {
      release();
    }
  }

  /**
   * Right before Clear all lets a task go: is it in the sandbox it was
   * archived in, with every checkout clean and its refs, HEAD and stash
   * entries as archived? "changed": archive it again (or keep it).
   */
  async stillArchived(taskId: string, archived: { sandbox: ArchiveSandbox; repos: readonly ArchivedRepo[] }, signal?: AbortSignal): Promise<"same" | "changed" | ArchiveFailure> {
    const task = this.mustGet(taskId);
    const sandbox = await this.archiveSandbox(task, signal, archived.sandbox);
    if (typeof sandbox === "string") return sandbox;
    const provider = this.sandboxProvider(task);
    const release = this.claim(sandbox.sandboxId);
    try {
      return await archiveStillCurrent(this.archiveTargets(task), async (script, timeoutMs) => {
        const result = await provider.exec(sandbox.sandboxId, script, { timeoutMs, signal });
        return { stdout: result.stdout, exitCode: result.exitCode };
      }, archived.repos);
    } finally {
      release();
    }
  }

  /**
   * Auto delivery's checks (src/auto-checks.ts), run by the plugin in the
   * task's sandbox at the pinned commits: never an agent's report of them.
   * `checks`: the project's own, as the owner set them and the approval
   * covers; null runs the approved commit's package.json scripts.
   * `install`: the project's dependency install before them (always by
   * default); each repo's goes into the task's history, with how long it took.
   */
  async runChecks(task: Task, targets: readonly CheckTarget[], checks: readonly ProjectCheck[] | null, signal?: AbortSignal, install: DependencyInstall = DEFAULT_DEPENDENCY_INSTALL): Promise<ChecksOutcome> {
    if (task.sandboxId === null || targets.length === 0) return { ok: false, reason: "the task has no checkout to run the checks in", runs: [] };
    let outcome: ChecksOutcome;
    try {
      const result = await this.sandboxProvider(task).exec(task.sandboxId, checksScript(targets, checks, install), { timeoutMs: checksTimeoutMs(checks, install), signal });
      outcome = parseCheckRun(result.stdout, targets, result.exitCode, checks);
    } catch (error) {
      return { ok: false, reason: `the checks couldn't run in the sandbox (${errorText(error)})`, runs: [] };
    }
    for (const run of outcome.installs ?? []) {
      const text = `Dependency install before the ship's checks in ${run.repo ?? run.path}: ${installText(run)}`;
      this.store.addEvent(task.id, "dependency-install", text);
      this.hooks.log.info(`${task.id}: ${text}`);
    }
    return outcome;
  }

  /**
   * The head a review saw, for push work (its review runs in the implementer's
   * sandbox): read when it starts, and again when an approving verdict
   * settles. Recorded on the implementer only when both reads agree, so a
   * commit made while it reviewed leaves no approved head (Team's standing
   * ship grants bind to it, src/team/consent.ts).
   */
  private async recordReviewStartHeads(reviewId: string, parent: Task): Promise<void> {
    const heads = await this.readHeads(parent, this.hooks.lifecycle);
    if (heads !== null) this.store.addEvent(reviewId, "review-head-start", JSON.stringify(heads));
  }
  /** A pull request's head and base when its review starts (auto delivery merges only that head). */
  private async recordReviewStartPullRequest(reviewId: string, parent: Task): Promise<void> {
    const facts = await getPullRequest(parent.repo!, parent.prUrl!, this.hooks.lifecycle).catch((error: unknown) => {
      this.hooks.log.warn(`read pull request head ${parent.id}: ${errorText(error)}`);
      return null;
    });
    if (facts !== null) this.store.addEvent(reviewId, "review-pr-start", JSON.stringify({ url: facts.url, head: facts.head, base: facts.base, baseBranch: facts.baseBranch }));
  }
  private async reviewedPullRequest(review: Task, parent: Task): Promise<{ pr: { url: string; head: string; base: string; baseBranch: string } | null; reason: string | null }> {
    const start = this.store.latestEvent(review.id, "review-pr-start");
    if (start === null) return { pr: null, reason: "its pull request head wasn't read when the review started" };
    const now = await getPullRequest(parent.repo!, parent.prUrl!, this.hooks.lifecycle).catch(() => null);
    if (now === null) return { pr: null, reason: "its pull request head couldn't be read when the review finished" };
    const before = JSON.parse(start.text) as { url: string; head: string; base: string; baseBranch: string };
    return before.head === now.head && before.url === now.url
      ? { pr: { url: now.url, head: now.head, base: before.base, baseBranch: now.baseBranch }, reason: null }
      : { pr: null, reason: "its pull request changed while the review ran" };
  }
  private async reviewedHeads(review: Task, parent: Task): Promise<{ heads: RepoHead[] | null; reason: string | null }> {
    const start = this.store.latestEvent(review.id, "review-head-start");
    if (start === null) return { heads: null, reason: "its head wasn't read when the review started" };
    const now = await this.readHeads(parent, this.hooks.lifecycle);
    if (now === null) return { heads: null, reason: "its head couldn't be read when the review finished" };
    const before = JSON.parse(start.text) as RepoHead[];
    return sameHeads(before, now) ? { heads: now, reason: null } : { heads: null, reason: "its commits changed while the review ran" };
  }

  /** The repos a task's work lands in: its checkout and the other project repos it cloned. */
  private shipTargets(task: Task): { path: string; baseBranch: string }[] {
    if (task.repoPath === null || task.baseBranch === null) return [];
    return [
      { path: task.repoPath, baseBranch: task.baseBranch },
      ...task.extraRepos
        .filter((extra): extra is { repo: string; baseBranch: string; path: string } => typeof extra.path === "string")
        .map((extra) => ({ path: extra.path, baseBranch: extra.baseBranch })),
    ];
  }

  /** Holds the existing lifecycle claim while a confirmed PR merge is rechecked.
   * This never wakes, stops or deletes a sandbox. The caller keeps it after merge.
   */
  async withMergeClaim<T>(id: string, action: (task: Task) => Promise<T>): Promise<T> {
    const task = await this.refreshChatTask(id);
    this.assertNotMoving(task.id);
    this.sizes.assertNotResizing(task, "ship");
    if (task.status !== "idle" || task.delivery !== "pr" || task.role === "review" || !task.prUrl || !task.repo) {
      throw new TaskError("Wait for this task's pull request to be ready before merging.", "not_mergeable");
    }
    if (task.sandboxId !== null && this.holdsSandbox(task.sandboxId)) throw new TaskError("This sandbox is in use. Try merging again once it finishes.", "sandbox_busy");
    const release = task.sandboxId === null ? () => {} : this.claim(task.sandboxId);
    try { return await action(this.mustGet(task.id)); } finally { release(); }
  }

  /**
   * After the merge guard's last GitHub read, read the chat strictly too.
   * The returned checks run synchronously before the approval's last word
   * and the merge submission, so a refused merge spends nothing.
   */
  async prepareToMerge(task: Task, signal?: AbortSignal): Promise<() => void> {
    await this.assertChatIdle(task, signal, "merge");
    return () => {
      signal?.throwIfAborted();
      this.assertSameTurn(task, "right before the merge", "merge");
      this.assertNotMoving(task.id);
      const current = this.mustGet(task.id);
      this.sizes.assertNotResizing(current, "ship");
      if (current.status !== "idle") throw new TaskError("Not merged: wait for the task's pull request to be ready.", "not_mergeable");
    };
  }

  /** Open tasks on a sandbox whose unshipped work would be lost with it. */
  async unshippedTasks(sandboxId: string, signal?: AbortSignal): Promise<Task[]> {
    const held: Task[] = [];
    for (const task of this.store.liveSandboxTasks(sandboxId)) if (await this.holdsUnshippedWork(task, signal)) held.push(task);
    return held;
  }

  /** Push work that may exist only in its sandbox (commits or files not shipped yet). */
  private async holdsUnshippedWork(task: Task, signal?: AbortSignal): Promise<boolean> {
    if (task.delivery !== "push" || task.role === "review" || task.turns === 0) return false;
    if (this.shippedSinceLastTurn(task)) return false;
    return (await this.unshippedCommits(task, signal)) !== 0;
  }

  /**
   * What refuses a ship of this task as it is now, before anything is read in
   * its sandbox (shipTask's own first checks): a ship that runs in the
   * background (src/ship-jobs.ts) refuses at once instead of saying so later.
   */
  assertShippable(task: Task): void {
    this.assertNotMoving(task.id);
    if (task.delivery !== "push") {
      throw new TaskError(`Task ${task.id} delivers through a pull request.`, "not_shippable", "Merge its pull request on GitHub.");
    }
    if (task.role === "review") throw new TaskError(`Task ${task.id} is a review; ship the task it reviewed.`, "not_shippable");
    if (task.status === "running" || task.status === "starting") throw new TaskError(`Task ${task.id} is still working.`, "task_running", "Ship it once its turn has finished.");
    if (task.status === "done" || task.status === "cancelled") throw new TaskError(`Task ${task.id} is ${task.status}.`, "task_closed");
    if (task.sandboxId === null || task.repoPath === null || task.baseBranch === null) {
      throw new TaskError(`Task ${task.id} has no checkout to ship.`, "not_shippable");
    }
    this.sizes.assertNotResizing(task, "ship"); // sizes
  }

  /**
   * A task chat's push or merge: a fresh reading of the chat
   * must say it's idle. A reading that fails or says nothing refuses the
   * ship (nothing is spent: the approval's last word comes after this, so a
   * later ship can go). A chat at work is recorded as the turn it is (its
   * approval on hold) and refuses too. Not syncChat: that one counts a failed
   * reading as nothing new.
   */
  private async assertChatIdle(task: Task, signal?: AbortSignal, action: "push" | "merge" = "push"): Promise<void> {
    const verb = action === "merge" ? "merged" : "shipped";
    const past = action === "merge" ? "merged" : "pushed";
    const current = this.store.get(task.id) ?? task;
    if (current.runner !== "chat") return;
    const state = current.threadId === null || this.hooks.chat === undefined ? null : await this.hooks.chat.state(current.threadId).catch(() => null);
    signal?.throwIfAborted();
    if (state !== null && !state.archived && !chatBusy(state)) return;
    if (state !== null && current.threadId !== null) {
      // At work (or archived): record what the chat shows, as the sweep would.
      if (await this.syncChat(current, Date.now()).catch(() => false)) this.hooks.changed([task.id]);
      this.assertSameTurn(task, `right before the ${action}`, action);
    }
    throw new TaskError(
      state === null
        ? `Not ${verb}: Harbormaster couldn't read task ${task.id}'s chat right before the ${action}, so it can't tell that no turn runs there, and nothing was ${past}.`
        : `Not ${verb}: task ${task.id}'s chat ${state.archived ? "was closed" : "is at work"} right before the ${action}, and nothing was ${past}.`,
      state === null ? "ship_check_failed" : "task_running",
      state === null ? "Try again in a moment: its approval wasn't used." : "Try again once the chat's turn has ended: its approval counts again only if the turn left the approved commits as they were.",
    );
  }

  /** Start a ship's stopped sandbox: a task chat's machine through bb (its retry plan kept), else a paced resume. */
  private async wakeForShip(sandboxId: string, signal?: AbortSignal): Promise<void> {
    const hostId = this.hooks.chat === undefined ? null : this.store.hostForSandbox(sandboxId);
    if (hostId !== null) {
      await this.sandboxAction(sandboxId, "resume", 0, signal, { keepPlan: true });
      await this.waitForSandbox(sandboxId, signal);
    } else {
      await this.ensureRunning(sandboxId, signal);
    }
  }

  /**
   * Push a worker's commits to the base branch. Only after the user approved
   * it (the caller checks that): the worker itself can't push in these
   * projects.
   */
  async shipTask(idOrPrefix: string, options: { keepOpen?: boolean; approval: string; signal?: AbortSignal; beforeShip?: (task: Task, targets: { path: string; baseBranch: string }[]) => Promise<void | { pin?: ShipPin[]; live?: () => void }> }): Promise<{ task: Task; shipped: ShipResult["shipped"]; sandbox: "deleted" | "kept" | "gone" | "none" }> {
    const task = await this.refreshChatTask(idOrPrefix);
    this.assertShippable(task);
    if (task.sandboxId === null) throw new TaskError(`Task ${task.id} has no checkout to ship.`, "not_shippable");
    const release = this.claim(task.sandboxId);
    let result: ShipResult;
    try {
      // A follow-up on its way, or a turn that starts or ends while the ship is on its way, stops it.
      this.assertSameTurn(task, "as the ship started");
      const sandbox = await this.sandboxProvider(task).findInfo(task.sandboxId, options.signal);
      if (sandbox === null) throw new TaskError(`Task ${task.id}'s sandbox is gone, and its unshipped commits with it.`, "sandbox_gone");
      if (!ACTIVE_STATES.has(sandbox.state)) await this.wakeForShip(task.sandboxId, options.signal);
      this.assertSameTurn(task, "while its sandbox started");
      // An expired login is renewed here where it can be (a stop and resume), before the guard and the push.
      await this.assertGithubLogin(task, { signal: options.signal, forShip: true });
      this.assertSameTurn(task, "while its GitHub login was checked");
      // Recheck a concrete approval while this sandbox is claimed, immediately
      // before any irreversible push. A rejected guard leaves the work intact.
      const checked = await options.beforeShip?.(this.store.get(task.id) ?? task, this.shipTargets(task));
      this.assertSameTurn(task, "while the ship was checked");
      // Someone writing in a task chat shows as a turn only once the chat is read: read it now, and push only on a reading that it's idle.
      await this.assertChatIdle(task, options.signal);
      // Nothing awaited from here to the push: the turn, a move or resize, then the approval's last word.
      this.assertSameTurn(task, "right before the push");
      this.assertNotMoving(task.id);
      this.sizes.assertNotResizing(task, "ship");
      // A pinned ship (an approval bound to a head) pushes exactly that
      // commit, never a rebased one, or nothing.
      const pin = checked ? checked.pin : undefined;
      const targets = this.shipTargets(task).map((target) => {
        if (pin === undefined) return target;
        const head = pin.find((repo) => repo.path === target.path);
        if (!head) throw new TaskError(`Not shipped: ${target.path} has no approved head.`, "approval_stale");
        return { ...target, expect: { head: head.head, base: head.base, ...(head.untouched ? { untouched: true as const } : {}) } };
      });
      // The approval's last word, with nothing awaited between it and the push
      // (auto delivery: a Pause up to here stops it).
      if (checked) checked.live?.();
      try {
        // Base commits another task of this plugin shipped are named with it.
        result = await this.repos.ship(this.sandboxProvider(task), task.sandboxId, targets, options.signal, (sha) => this.store.shippedBy(sha, task.id));
      } catch (error) {
        // Repos that landed before a later one failed are recorded as shipped.
        const partial = (error as { shipped?: ShipResult["shipped"] }).shipped ?? [];
        if (partial.length > 0) {
          this.store.addEvent(
            task.id,
            "shipped-partly",
            `Shipped ${partial.map((entry) => `${entry.commits} commit${entry.commits === 1 ? "" : "s"} to ${entry.baseBranch} (${entry.sha.slice(0, 7)})`).join(", ")} before it stopped; the rest is still unshipped`,
          );
        }
        if (error instanceof ProviderError) {
          const conflict = (error as { conflict?: (ShipConflict & { path: string; baseBranch: string }) | null }).conflict ?? null;
          if (error.code === "ship_conflict") this.noteShipConflict(task, error.message, conflict);
          // GitHub refused the fetch or the push, nothing landed: an expired login says exactly what fixes it.
          // No retry here: the approval's last word was spent on this push.
          if (partial.length === 0 && (error.code === "ship_fetch" || error.code === "ship_push")) {
            const login = await this.readGithubLogin(task, options.signal);
            if (login.valid === false) throw this.expiredGithubLogin(task, login.expiresAt, { forShip: true, refused: error.code === "ship_fetch" ? "fetch" : "push" });
          }
          // What landed stays on the error, for the caller's record (auto delivery logs each landed repo with Undo).
          throw Object.assign(new TaskError(error.message, error.code ?? "ship_failed"), { shipped: partial });
        }
        throw error;
      }
    } finally {
      release();
    }
    if (result.shipped.length === 0) {
      throw new TaskError(`Task ${task.id} has no commits that aren't on ${task.baseBranch} yet.`, "nothing_to_ship", "Ask the task's agent to commit its changes first.");
    }
    const summary = result.shipped.map((entry) => `${entry.commits} commit${entry.commits === 1 ? "" : "s"} to ${entry.baseBranch} (${entry.sha.slice(0, 7)})`).join(", ");
    this.store.addEvent(task.id, "shipped", `Shipped ${summary}; approved ${options.approval}`);
    // Shipped: an approval kept from a conflict has done its job.
    if (task.shipApproval !== null) this.store.update(task.id, { shipApproval: null });
    // Nothing left to ship, unless a follow-up started during the push.
    this.store.transition(task.id, ["idle"], { unshipped: 0 }, { promptId: task.promptId });
    this.hooks.changed([task.id]);
    // A follow-up that started during the push keeps the task (and its sandbox) open.
    const now = this.store.get(task.id) ?? task;
    if (options.keepOpen || now.status !== "idle" || now.turns !== task.turns) return { task: now, shipped: result.shipped, sandbox: "kept" };
    const closed = await this.closeTask(task.id, { status: "done", signal: options.signal });
    return { task: closed.task, shipped: result.shipped, sandbox: closed.sandbox };
  }

  /** Explicit continuation of an allocated rental whose app task never started. */
  async recoverAllocatedMac(idOrPrefix:string,machineId:string,userApproved:boolean,adoptLegacyLease?:LegacyMacAdoptionEvidence):Promise<Task> {
    function refuse(message:string):never {throw new TaskError(`${message} The existing Mac, release plan, and credentials are preserved. No new rental was requested.`,"mac_recovery_refused");}
    if (!userApproved) throw new TaskError("Recovering allocated Mac work needs the user's explicit request.","approval_required");
    const proof=adoptLegacyLease===undefined ? null : legacyMacAdoptionSchema.safeParse(adoptLegacyLease);
    if (proof && !proof.success) refuse("The legacy adoption evidence is incomplete or invalid.");
    const adoption=proof?.success ? proof.data : null;
    const original=this.mustGet(idOrPrefix);
    if (this.ownMacRestarts.has(original.id) || this.dispatches.has(original.id)) refuse("This task start is already being handled.");
    if (original.status!=="failed" || original.sandboxSystem!=="macos" || original.sandboxProvider!=="instabox" || original.turns!==0 || original.threadId || original.hostId || original.environmentId || original.repoPath || original.promptId || original.conversationId || original.unshipped || original.shipApproval || original.claudePaidContinuation || original.claudePaidContinuationRevoked || original.role==="review" || original.parentTaskId) refuse("Only an untouched failed zero-turn Instabox Mac task can be recovered.");
    const history=this.store.history({taskId:original.id,limit:100}).events;
    const latestFailure=history.find(event=>event.kind==="stopped");
    const failure=history.find(event=>event.kind==="stopped" && ["lease_unknown","creation_allocated"].includes(event.cause ?? ""));
    // A failed setup can follow successful admission on this same task. The
    // durable stages distinguish that case from an arbitrary zero-turn failure;
    // no assigned checkout, machine, chat or worker may have survived it.
    const stages=this.store.events(original.id,1000).filter(event=>["mac-recovery-approved","mac-recovered","failed","mac-start-preserved"].includes(event.kind));
    const continuing=latestFailure!==undefined && latestFailure!==failure;
    if (!failure || !latestFailure || (continuing && (adoption || original.sandboxId!==machineId || !original.ownsSandbox || original.extraRepos.some(repo=>repo.path) || original.prUrl || original.result || stages.slice(-4).map(event=>event.kind).join(",")!=="mac-recovery-approved,mac-recovered,failed,mac-start-preserved" || latestFailure.source!=="system" || latestFailure.to!=="broken" || !original.finishedAt || Date.parse(latestFailure.at)<Date.parse(original.finishedAt) || Date.parse(latestFailure.at)-Date.parse(original.finishedAt)>1000))) refuse("This failure does not prove an allocated Mac admission failure or its preserved zero-turn setup.");
    const sources=this.store.list({limit:1000}).filter(task=>(this.store.ownMacEventData(task.id,"ownmac-rental-answer") as {replacementId?:string}|null)?.replacementId===original.id);
    if (sources.length!==1) refuse("The original consumed rental approval could not be identified uniquely.");
    const source=sources[0]!;
    if (this.ownMacStarts.has(source.id)) refuse("The source request is already handling a task start.");
    const start={controller:new AbortController(),replacementId:original.id};
    const recoverySignal=AbortSignal.any([start.controller.signal,this.hooks.lifecycle]);
    const consent=macRentalQuoteSchema.safeParse(this.store.ownMacEventData(original.id,"ownmac-rental-approved") ?? this.store.ownMacEventData(source.id,"ownmac-rental-offer"));
    if (!consent.success || consent.data.provider!=="instabox" || source.status!=="cancelled" || source.turns!==0 || source.repo!==original.repo || source.brief!==original.brief || source.boatProject!==original.boatProject || source.projectId!==original.projectId || source.provider!==original.provider || source.model!==original.model || source.runner!==original.runner || source.orchestratorThreadId!==original.orchestratorThreadId || this.store.latestEvent(source.id,"cancelled")) refuse("The original task intent or approved rental terms cannot be confirmed.");
    for (const key of ["role","branch","baseBranch","snapshot","environment","purpose","tier","reasoningEffort","delivery"] as const) if (source[key]!==original[key]) refuse("The linked task no longer matches the original request.");
    const repoIntent=(task:Task)=>JSON.stringify(task.extraRepos.map(({repo,baseBranch})=>({repo,baseBranch})));
    if (repoIntent(source)!==repoIntent(original)) refuse("The linked task repository intent changed.");
    const quote=consent.data!;
    const allocation=this.store.ownMacEventData(original.id,"ownmac-allocation") as {machineId?:string;provider?:string;leaseId?:string;startedAt?:string}|null;
    if (!machineId || (original.sandboxId && original.sandboxId!==machineId) || (allocation && (allocation.machineId!==machineId || allocation.provider!=="instabox"))) refuse("This machine does not match the task's recorded allocation.");
    if (adoption && (adoption.sourceTaskId!==source.id || failure.cause!=="lease_unknown" || adoption.failedAt!==original.finishedAt || Date.parse(failure.at)<Date.parse(adoption.failedAt) || Date.parse(failure.at)-Date.parse(adoption.failedAt)>1000)) refuse("The adoption evidence does not match the original failed admission and consumed approval.");
    const sourceVersion=source.updatedAt;
    let inserted=false;
    const assertCurrent=()=>{
      this.hooks.lifecycle.throwIfAborted();
      const releaseIntent=this.store.macLeases.releaseIntent(machineId);
      if ((releaseIntent && Date.parse(releaseIntent.at)>=Date.parse(original.createdAt)) || [original.id,source.id].some(id=>["cancelled","done","sandbox-deleted","discarded"].some(kind=>this.store.latestEvent(id,kind)))) refuse("A stop, delete, cancellation, or discard request prevents recovery of this allocation.");
      const task=this.store.get(original.id),request=this.store.get(source.id);
      if (!task || task.status!==(inserted?"starting":"failed") || task.turns!==0 || (!inserted && (task.threadId || task.hostId || task.environmentId || task.repoPath || task.promptId || task.conversationId || task.finishedAt!==original.finishedAt || task.extraRepos.some(repo=>repo.path))) || (request?.status!=="cancelled" || request.updatedAt!==sourceVersion) || this.store.latestEvent(source.id,"cancelled") || (this.store.ownMacEventData(source.id,"ownmac-rental-answer") as {replacementId?:string}|null)?.replacementId!==task.id) refuse("The task or its original request changed during recovery.");
      for (const key of ["title","brief","repo","branch","provider","model","tier","role","reasoningEffort","runner","sandboxSystem","sandboxProvider","delivery","boatProject","projectId","orchestratorThreadId","snapshot","environment","purpose"] as const) if (task[key]!==original[key]) refuse("The task intent changed during recovery.");
      // Repository preparation may discover a default base when none was set.
      if ((!inserted || original.baseBranch!==null) && task.baseBranch!==original.baseBranch) refuse("The task base branch changed during recovery.");
      if (repoIntent(task)!==repoIntent(original)) refuse("The task repository intent changed during recovery.");
    };
    const project=governingProject(this.hooks.projects?.() ?? [],original.boatProject,original.repo);
    const assertProject=()=>{
      const current=governingProject(this.hooks.projects?.() ?? [],original.boatProject,original.repo);
      if (original.boatProject && (!current || current.id!==original.boatProject)) refuse("The task's project no longer exists.");
      if (current && (JSON.stringify(current)!==JSON.stringify(project) || ([original.repo,...original.extraRepos.map(r=>r.repo)].filter(Boolean) as string[]).some(repo=>!current.repos.some(r=>r.repo.toLowerCase()===repo.toLowerCase())))) refuse("The project's routing or repository intent changed.");
      if (current?.sandboxSystem==="linux" || (current?.sandboxProvider && !["boat","ownmac","instabox"].includes(current.sandboxProvider))) refuse("The project no longer permits this Mac route.");
    };
    const provider=this.sandboxProviders.get("instabox");
    if (!provider) refuse("Instabox is unavailable or disabled.");
    const activeProvider=provider!;
    const existingReservations=this.store.macLeases.snapshot().tasks.filter(task=>task.taskId===original.id);
    const continuationLease=continuing ? this.store.macLeases.held(machineId).find(lease=>lease.id===existingReservations[0]?.leaseId && lease.provider==="instabox") : null;
    if (continuing && (!continuationLease || continuationLease.kept || continuationLease.releaseAt!==continuationLease.paidUntil || existingReservations.length!==1 || (existingReservations[0]!.workTurns ?? 0)!==0 || (existingReservations[0]!.workOutcome!==null && existingReservations[0]!.workOutcome!=="clean"))) refuse("The preserved setup no longer has its original release plan and single held lease reservation.");
    const existingAdoption=continuationLease ? this.store.macLeases.adoptions().find(row=>row.leaseId===continuationLease.id) : null;
    if (existingAdoption && (existingAdoption.endedAt || existingAdoption.evidence.taskId!==original.id || existingAdoption.evidence.sourceTaskId!==source.id)) refuse("The existing adoption does not belong to this task's original approval.");
    let expectedLease:string|null=continuationLease?.id ?? null;
    let expectedRelease:string|null|undefined;
    let legacyAdopted=false;
    let pendingAdoption:{current:NonNullable<ReturnType<typeof instaboxLeaseInput>> & {scheduledReleaseAt:string|null;physicalLeaseId:string};revision:number;observedAt:string}|null=null;
    const assertReservation=()=>{
      if (!continuationLease) return;
      const lease=this.store.macLeases.held(machineId).find(row=>row.id===continuationLease.id);
      if (!lease || lease.startedAt!==continuationLease.startedAt || lease.paidUntil!==continuationLease.paidUntil || lease.releaseAt!==continuationLease.releaseAt || lease.kept!==continuationLease.kept || JSON.stringify(this.store.macLeases.tasks(lease.id).filter(task=>task.taskId===original.id))!==JSON.stringify(existingReservations) || JSON.stringify(this.store.macLeases.adoptions().find(row=>row.leaseId===lease.id) ?? null)!==JSON.stringify(existingAdoption ?? null)) refuse("The preserved reservation, adoption, or original release plan changed.");
    };
    const validate=async(signal:AbortSignal,enrolledHostId?:string):Promise<Sandbox>=>{
      assertCurrent();assertProject();signal.throwIfAborted();
      if (this.sandboxProviders.get("instabox")!==activeProvider) refuse("The configured provider changed during recovery.");
      if (this.macPreparing.has(machineId) || this.macCleaning.has(machineId) || (!inserted && this.holdsSandbox(machineId)) || this.isMovingSandbox(machineId) || this.sizes.isResizing(machineId)) refuse("The allocated Mac is already busy with another operation.");
      const knownHost=await this.hooks.chat?.findMachine(machineId,{strict:true});
      const allowedHost=enrolledHostId && inserted && this.store.get(original.id)?.hostId===enrolledHostId ? enrolledHostId : null;
      if (this.store.sandboxTasks(machineId).some(task=>task.id!==original.id) || (this.store.machineForSandbox(machineId) ?? null)!==allowedHost || (knownHost ?? null)!==allowedHost) refuse("This Mac already has an app workspace or other task history.");
      if (allowedHost && await this.hooks.chat!.machineBusy(allowedHost)) refuse("The newly enrolled Mac has conflicting app work.");
      if (allowedHost) {
        const settings=await this.settings();
        if (settings.notConnectedAgents.includes(original.provider) || (onlyAgent(settings.agents)!==null && onlyAgent(settings.agents)!==original.provider)) refuse("The original agent account is no longer available.");
        await activeProvider.assertTaskReady?.({agent:original.provider,runner:original.runner,repos:[original.repo,...original.extraRepos.map(repo=>repo.repo)].filter((repo):repo is string=>repo!==null),sandboxId:machineId,signal});
      }
      const revision=this.store.macLeases.revision();
      const machine=await activeProvider.info(machineId,signal);
      assertCurrent();assertProject();signal.throwIfAborted();
      const mac=machine.mac;
      if (machine.id!==machineId || machine.system!=="macos" || machine.state!=="idle" || machine.health!=="ok" || machine.error || !mac) refuse("The provider did not confirm an idle healthy Mac with a current physical lease.");
      if ((!original.sandboxId && !allocation) && machine.name!==instaboxMachineName(`bb ${original.id} ${slug(original.title)}`)) refuse("The provider machine name does not bind it to this failed task.");
      if ((allocation?.leaseId && allocation.leaseId!==mac.leaseId) || (allocation?.startedAt && Date.parse(allocation.startedAt)!==Date.parse(mac.startedAt))) refuse("The physical lease identity changed.");
      if (Date.parse(mac.startedAt)>Date.parse(original.finishedAt ?? original.updatedAt)+1000) refuse("This physical lease began after the original allocation failure.");
      const duration=Date.parse(mac.chargeUntil)-Date.parse(mac.startedAt);
      const close=(a:number,b:number)=>Math.abs(a-b)<1e-8;
      // Recovery consumes remaining prepaid time; it cannot accept fresh terms
      // or cross the scheduled provider hand-back while app setup is starting.
      if (quote.currency!=="USD" || mac.model!==quote.model || !close(mac.minimumCost,quote.minimumCost) || !close(mac.hourPrice,quote.hourPrice) || Math.abs(duration-quote.minimumHours*3_600_000)>1000 || mac.cpus!==quote.cpus || mac.memoryMiB!==quote.memoryMiB || Date.parse(mac.startedAt)>Date.now() || Date.parse(mac.startedAt)<Date.parse(original.createdAt)-60_000) refuse("The current physical lease does not match the approved model and paid terms.");
      const settings=await this.settings();
      const boundary=Math.min(Date.parse(mac.chargeUntil),machine.scheduledReleaseAt?Date.parse(machine.scheduledReleaseAt):Infinity);
      if (!Number.isFinite(boundary) || boundary-Date.now()<(settings.macHandBackMarginMinutes ?? 30)*60_000) refuse("There is too little confirmed prepaid time before hand-back to start safely.");
      const confirmed=instaboxLeaseInput(this.store.macLeases,machine);
      if (confirmed && !adoption && !continuing) this.store.macLeases.restoreCurrent(confirmed,{revision,allowLegacy:true});
      let lease=this.store.macLeases.held(machineId).find(l=>l.provider==="instabox" && l.size===mac.model && Date.parse(l.startedAt)===Date.parse(mac.startedAt) && Date.parse(l.paidUntil)===Date.parse(mac.chargeUntil) && close(l.minimumCost,mac.minimumCost) && close(l.hourPrice,mac.hourPrice) && l.currency==="USD");
      pendingAdoption=null;
      if (lease && adoption && !legacyAdopted) refuse("Explicit legacy adoption requires its original ended legacy row; use ordinary recovery for a held lease.");
      if (!lease && adoption && confirmed) {
        const raw=this.store.macLeases.rawList().find(row=>row.id===adoption.ledgerId);
        const endDelay=Date.parse(adoption.endedAt)-Date.parse(adoption.failedAt);
        if (!raw || raw.id!==confirmed.id || raw.endEvidence!=="legacy" || raw.endReason!=="deleted"
          || raw.kept || raw.releaseAt!==null || !raw.endedAt || raw.endedAt!==adoption.endedAt
          || !(endDelay>0 && endDelay<=10_000) || adoption.leaseId!==mac.leaseId
          || adoption.startedAt!==mac.startedAt || adoption.paidUntil!==mac.chargeUntil
          || raw.machineId!==machineId || raw.provider!=="instabox" || raw.size!==mac.model
          || raw.startedAt!==mac.startedAt || raw.paidUntil!==mac.chargeUntil
          || !close(raw.minimumCost,mac.minimumCost) || !close(raw.hourPrice,mac.hourPrice)
          || raw.currency!=="USD" || raw.cpus!==mac.cpus || raw.memoryMiB!==mac.memoryMiB
          || Date.parse(mac.startedAt)>Date.parse(adoption.failedAt)
          || Date.parse(adoption.endedAt)>=Date.parse(mac.chargeUntil)
          || machine.scheduledReleaseAt!==mac.chargeUntil) refuse("The legacy deleted row and provider lease do not match the exact failed-start evidence.");
        if (this.store.macLeases.revision()!==revision) refuse("The lease changed during the current provider read.");
        lease=raw;
        pendingAdoption={current:{...confirmed,scheduledReleaseAt:machine.scheduledReleaseAt ?? null,physicalLeaseId:mac.leaseId},revision,observedAt:new Date().toISOString()};
      }
      if (!lease || !confirmed || confirmed.id!==lease.id || (expectedLease!==null && expectedLease!==lease.id)) refuse("The current physical lease is absent or ended in the ledger; its history needs read-only diagnosis before recovery.");
      assertReservation();
      expectedLease=lease.id;
      if (expectedRelease!==undefined && expectedRelease!==(machine.scheduledReleaseAt ?? null)) refuse("The provider release plan changed during recovery.");
      expectedRelease=machine.scheduledReleaseAt ?? null;
      if (!pendingAdoption && (lease.releaseAt ?? null)!==(machine.scheduledReleaseAt ?? null)) refuse("The provider and ledger release plans disagree.");
      const need=macTaskResources(activeProvider,original.startOptions?.machineType ?? "default");
      if (continuationLease && (mac.startedAt!==continuationLease.startedAt || mac.chargeUntil!==continuationLease.paidUntil || existingReservations[0]!.cpus!==need.vcpus || existingReservations[0]!.memoryMiB!==need.memMiB)) refuse("The original physical lease or reserved task resources changed.");
      if (need.vcpus>lease.cpus || need.memMiB>lease.memoryMiB || this.store.macLeases.tasks(lease.id).some(t=>t.taskId!==original.id || (t.workTurns ?? 0)>0 || (t.workOutcome!==null && t.workOutcome!=="clean")) || (await this.machineBusy(this.store.sandboxTasks(machineId).filter(t=>t.id!==original.id)))) refuse("The Mac has existing work, uncertain reservations, or insufficient resources.");
      if ((await activeProvider.conversations(machineId,signal)).length) refuse("The Mac has provider-native conversation history.");
      const sample=await activeProvider.processes(machineId,signal);
      if (sample.live!==true || busyProcesses(sample).length) refuse("The current machine work state could not be confirmed idle.");
      if (allowedHost && await this.hooks.chat!.machineBusy(allowedHost)) refuse("The newly enrolled Mac has conflicting app work.");
      assertReservation();
      assertCurrent();assertProject();signal.throwIfAborted();
      if (this.sandboxProviders.get("instabox")!==activeProvider || (!pendingAdoption && !this.store.macLeases.held(machineId).some(row=>row.id===lease!.id && row.releaseAt===(machine.scheduledReleaseAt ?? null))) || boundary-Date.now()<(settings.macHandBackMarginMinutes ?? 30)*60_000) refuse("The provider, held lease, or remaining prepaid time changed before dispatch.");
      return machine;
    };
    this.ownMacRestarts.add(original.id);
    this.ownMacStarts.set(source.id,start);
    try {
      const prepared=await this.withMacLock(async()=>{
        await validate(recoverySignal);
        const settings=await this.settings();
        if (settings.notConnectedAgents.includes(original.provider) || (onlyAgent(settings.agents)!==null && onlyAgent(settings.agents)!==original.provider)) refuse("The original agent account is no longer available.");
        await this.hooks.preflight?.({agent:original.provider,runner:original.runner,environment:original.environment,newSandbox:false,provider:"instabox"});
        await activeProvider.capacity(recoverySignal); // Account authentication must still work; no new-start quota is consumed.
        await activeProvider.assertTaskReady?.({agent:original.provider,runner:original.runner,repos:[original.repo,...original.extraRepos.map(r=>r.repo)].filter((r):r is string=>r!==null),sandboxId:machineId,signal:recoverySignal});
        await this.assertSubscriptionRoom(original.provider,{settings,runner:original.runner,projectId:original.boatProject,repo:original.repo,signal:recoverySignal});
        assertCurrent();assertProject();
        return this.prepareTask({
          title:original.title, brief:original.brief, role:original.role,
          repo:original.repo, branch:original.branch, baseBranch:original.baseBranch,
          provider:original.provider, model:original.model, tier:original.tier as Tier|null,
          reasoningEffort:original.reasoningEffort,
          userApproved:this.store.latestEvent(original.id,"approval")!==null,
          runner:original.runner, purpose:original.purpose, compactTitle:original.compactTitle,
          projectId:original.projectId, environment:original.environment,
          snapshot:original.snapshot ?? "none",
          project:project ? {
            ...toOrchestratorProject(normalizeProject({...project,repos:project.repos.map(r=>({repo:r.repo,baseBranch:(r as ProjectRepo).baseBranch ?? "main"}))})),
            ...(!original.repo ? {repos:[]} : {}),
          } : undefined,
          orchestratorThreadId:original.orchestratorThreadId,
          sandbox:machineId, sandboxSystem:"macos",
          machineType:original.startOptions?.machineType,
          confirmUntrustedChat:original.startOptions?.confirmUntrustedChat,
          signal:recoverySignal,
          macRecovery:{machineId,validate,assertCurrent},
          queuedStart:{
            taskId:original.id,
            beforeInsert:async()=>{await validate(recoverySignal);},
            insert:record=>{
          assertCurrent();assertProject();
          for (const key of ["repo","branch","baseBranch","provider","model","reasoningEffort","runner","sandboxSystem","delivery","boatProject"] as const) if ((record[key] ?? null)!==(original[key] ?? null)) refuse("Current task settings would change the approved work.");
          if (repoIntent(record)!==repoIntent(original)) refuse("The project repository list or base branches changed.");
          let task:Task|null=null;
          const admit=()=>{task=this.store.transition(original.id,["failed"],{status:"starting",error:null,finishedAt:null,notifiedAt:null});return task!==null;};
          if (pendingAdoption && adoption) {
            const overlay=this.store.macLeases.adoptLegacyDeleted(adoption.ledgerId,pendingAdoption.current,{revision:pendingAdoption.revision,taskId:original.id,sourceTaskId:source.id,failureCause:"lease_unknown",failedAt:adoption.failedAt,observedAt:pendingAdoption.observedAt,expectedEndedAt:adoption.endedAt,operatorProof:adoption,admit});
            if (!overlay) refuse("The evidence-bound legacy adoption could not be admitted atomically.");
            legacyAdopted=true;
            ownMacEvent(this.store,original.id,"ownmac-legacy-adoption",{proof:adoption,leaseId:overlay.id,observedAt:pendingAdoption.observedAt},"The operator explicitly attested that no stop or release was requested and supplied this exact original lease evidence.");
            this.store.addEvent(original.id,"mac-legacy-adopted",`Explicitly adopted existing physical lease ${adoption.ledgerId} after verifying the original failed admission. The legacy ended row is preserved for audit; no new minimum or provider change was authorized.`);
          } else admit();
          if (!task) refuse("The task changed before recovery could start.");
          inserted=true;
          this.store.addEvent(original.id,"mac-recovery-approved",`The user requested recovery on existing Mac ${machineId}, with the same lease and release schedule; no new rental is authorized.`);
          return task!;
            },
          },
        });
      });
      return await prepared.run();
    } finally {
      this.ownMacRestarts.delete(original.id);
      if (this.ownMacStarts.get(source.id)===start) this.ownMacStarts.delete(source.id);
    }
  }

  /** Explicit owner recovery of a cancelled chat whose original workspace still exists. No turn or VM is started. */
  async reopenTask(idOrPrefix: string, userApproved: boolean): Promise<Task> {
    if (!userApproved) throw new TaskError("Reopening cancelled work needs the user's explicit request.","approval_required");
    const task = this.mustGet(idOrPrefix);
    if (task.status !== "cancelled" || task.runner !== "chat" || !task.threadId || !task.sandboxId || !this.hooks.chat) throw new TaskError("Only a cancelled task chat with its original sandbox can be reopened.","task_not_reopenable");
    const state = await this.hooks.chat.state(task.threadId);
    if (!state || state.archived || state.status !== "idle" || !state.environmentId || state.queued > 0 || state.backgroundAgents > 0 || (state.workflows ?? 0) > 0) throw new TaskError("The original task chat must have an idle, available workspace before it can be reopened.","task_not_reopenable");
    await this.sandboxProvider(task).info(task.sandboxId);
    const reopened = this.store.transition(task.id,["cancelled"],{status:"idle",environmentId:state.environmentId,readyAt:null,readyNote:null,error:null,shipApproval:null});
    if (!reopened) throw new TaskError("The task changed while its workspace was checked.","task_changed");
    this.store.addEvent(task.id,"reopened","Reopened the existing task and checkout at the user's explicit request. No agent turn or sandbox was started.");
    // Closing removed the project source Boat added for its machine: add it back, as before the close (never fatal).
    if (reopened.hostId !== null && reopened.repoPath !== null && !isPersonalProject(reopened.projectId) && !this.inPersonalFallback(reopened.id)) {
      await this.ensureProjectSource(reopened.id, reopened.projectId!, reopened.hostId, reopened.repoPath).catch((error) => {
        this.hooks.log.warn(`task ${reopened.id}: project source: ${errorText(error)}`);
        this.store.addEvent(reopened.id, "project-source", `Couldn't add the sandbox back to bb project ${reopened.projectId}: ${clip(errorText(error), 300)}`);
      });
    }
    this.hooks.changed([task.id]);
    return reopened;
  }

  async closeTask(
    idOrPrefix: string,
    options: { status?: "done" | "cancelled"; keepSandbox?: boolean; discard?: boolean; signal?: AbortSignal; /** Internal linked-request cancellation only; never accepted from RPC. */ preserveMacWork?: boolean } = {},
  ): Promise<{ task: Task; sandbox: "deleted" | "kept" | "gone" | "none" }> {
    const task = this.mustGet(idOrPrefix);
    const mac = task.sandboxId !== null && (task.sandboxProvider === "ownmac" || this.store.macLeases.held(task.sandboxId).length > 0);
    return mac ? this.withMacLock(() => this.closeTaskInner(idOrPrefix,options)) : this.closeTaskInner(idOrPrefix,options);
  }

  private async closeTaskInner(idOrPrefix: string, options: { status?: "done" | "cancelled"; keepSandbox?: boolean; discard?: boolean; signal?: AbortSignal; preserveMacWork?: boolean }): Promise<{ task: Task; sandbox: "deleted" | "kept" | "gone" | "none" }> {
    const settings = await this.settings();
    let task = this.mustGet(idOrPrefix);
    this.sizes.assertNotResizing(task, "close"); // sizes
    // A move to a chat in flight stops (and rolls back) first; then the row is current.
    const move = this.moves.get(task.id);
    if (move !== undefined) {
      move.controller.abort("closed");
      await move.done.catch(() => undefined);
      task = this.store.get(task.id) ?? task;
    }
    const unfinished = task.status === "running" || task.status === "starting";
    const status: TaskStatus = options.status ?? (unfinished ? "cancelled" : "done");
    const leases = task.sandboxId ? this.store.macLeases.held(task.sandboxId) : [];
    // Linked-request cancellation must stop the turn before inspecting its
    // Mac work. Existing outcome checks retain unshipped or uncertain work
    // without turning a clean paid lease into a permanent keep.
    const preserveMacWork=options.preserveMacWork===true && task.sandboxSystem==="macos" && task.sandboxId!==null && (task.sandboxProvider==="ownmac" || leases.length>0);
    const discard=options.discard===true && !preserveMacWork;
    // Unshipped work lives only in its sandbox: closing (or cancelling) throws it away.
    const keep = options.keepSandbox ?? !settings.deleteSandboxOnClose;
    if (!preserveMacWork && !discard && !keep && (await this.holdsUnshippedWork(task, options.signal))) {
      throw new TaskError(
        `Task ${task.id}'s work hasn't shipped, and closing it deletes its sandbox.`,
        "unshipped_work",
        "Ship it once the user approves (Ship on the overview, or boat_ship after their OK in chat), or ask the user whether to throw the work away.",
      );
    }
    const shippedBeforeClose = leases.length > 0 && this.shippedSinceLastTurn(task);
    let permanentMacKeep = options.keepSandbox === true && leases.length > 0;
    if (permanentMacKeep) for (const lease of leases) await this.keepMacLease(lease,options.signal);
    const updated = this.store.update(task.id, { status, finishedAt: new Date().toISOString(), shipApproval: null, ...(task.claudePaidContinuation ? { claudePaidContinuation: false, claudePaidContinuationRevoked: true } : {}) }) ?? task;
    if (task.claudePaidContinuation) this.store.addEvent(task.id, "claude-continuation-revoked", "Claude continuation permission closed with this task. Reopening work does not restore payment permission.");
    // Stop an in-flight dispatch, then the running turn.
    this.dispatches.get(task.id)?.abort();
    const rentalStart=this.ownMacStarts.get(task.id);
    if(rentalStart) {
      rentalStart.controller.abort();
      const child=rentalStart.replacementId ? this.store.get(rentalStart.replacementId) : null;
      if(child?.status==="starting") {
        this.store.transition(child.id,["starting"],{status:"cancelled",finishedAt:new Date().toISOString()});
        this.store.addEvent(child.id,"cancelled",`Source rental request ${task.id} was cancelled.`);
        this.dispatches.get(child.id)?.abort();this.hooks.changed([child.id]);
      } else if(child?.status==="running") {
        // Cancelling an unstarted source never authorizes discarding work
        // already produced by its linked execution task.
        await this.closeTask(child.id,{...options,status:"cancelled",keepSandbox:undefined,discard:false,preserveMacWork:true});
      }
    }
    if (task.status === "running" && task.runner === "chat" && task.threadId && this.hooks.chat) {
      await this.hooks.chat.stop(task.threadId).catch(() => undefined);
    } else if (task.status === "running" && task.sandboxId && task.conversationId) {
      await this.sandboxProvider(task).interrupt(task.sandboxId, task.conversationId, options.signal).catch(() => undefined);
    }
    if (leases.length) {
      const outcome = await this.macCloseOutcome(task,options.signal,discard,shippedBeforeClose);
      for (const lease of leases) {
        this.store.macLeases.resolveTask(lease.id,task.id,outcome,task.turns);
        if (outcome === "unshipped") { await this.keepMacLease(lease,options.signal); permanentMacKeep = true; }
      }
    }
    this.store.addEvent(task.id, status, status === "done" ? "Closed" : "Cancelled");
    let sandbox: "deleted" | "kept" | "gone" | "none" = "none";
    const current = this.store.get(task.id) ?? task;
    const sandboxId = current.sandboxId;
    if (sandboxId !== null && current.sandboxProvider === "ownmac") {
      try {
        let removed = current.hostId === null;
        if (current.hostId && this.hooks.chat) {
          try {
            for (const threadId of this.store.chatThreads(task.id)) await this.hooks.chat.archive(threadId);
            removed = (await this.removeMachineIfUnused(current)) === "deleted";
          } catch { removed = false; }
        }
        await this.sandboxProviders.all.find(p=>p.id==="ownmac")?.closeTaskCredentials?.(sandboxId,options.signal,removed);
      }
      catch(error) { this.store.addEvent(task.id,"credential-cleanup-failed",errorText(error)); this.hooks.changed([task.id]); if(task.orchestratorThreadId && task.orchestratorThreadId!==task.threadId)await this.hooks.tell?.(task.orchestratorThreadId,taskMarker("task",task.id)).catch(()=>undefined); throw error; }
      sandbox = "kept";
      this.store.addEvent(task.id,"sandbox","Kept Your Mac and its work; task credentials removed and verified.");
    } else if (sandboxId !== null && this.store.macLeases.held(sandboxId).length > 0) {
      sandbox = "kept";
      this.store.addEvent(task.id, "sandbox", permanentMacKeep ? "Kept the Mac; automatic hand-back is off until it is deleted manually." : "Kept the paid Mac lease for reuse until hand-back.");
    } else if (this.isNativeChat(current)) {
      sandbox = sandboxId === null ? "none" : "kept";
      this.store.addEvent(task.id, "sandbox", "Kept the native chat and its core-owned machine.");
    } else if (current.runner === "chat" && this.hooks.chat) {
      // bb owns the machine: archiving the task's chats lets bb remove it
      // (and delete the sandbox) once no other chat needs it.
      const keep = options.keepSandbox ?? !settings.deleteSandboxOnClose;
      if (keep) {
        sandbox = sandboxId === null ? "none" : "kept";
      } else {
        for (const threadId of this.store.chatThreads(task.id)) {
          await this.hooks.chat.archive(threadId).catch((error) => this.hooks.log.warn(`archive ${threadId}: ${errorText(error)}`));
        }
        this.store.addEvent(task.id, "chat-archived", "Archived the task's chats");
        // Machines the plugin creates aren't removed with their last chat; removing
        // the machine makes the provider delete the sandbox.
        const removed = await this.removeMachineIfUnused(current);
        sandbox = removed === "none" ? (sandboxId === null ? "none" : await this.releaseSandbox(sandboxId, task.id, options.signal)) : removed;
      }
    } else if (sandboxId !== null) {
      // A try to move it to a chat cut short (a restart) may have left a machine there.
      await this.detachLeftoverMachine(current);
      const keep = options.keepSandbox ?? !settings.deleteSandboxOnClose;
      sandbox = keep ? "kept" : await this.releaseSandbox(sandboxId, task.id, options.signal);
      if (sandbox === "deleted") this.store.addEvent(task.id, "sandbox", `Deleted sandbox ${sandboxId}`);
    }
    // A kept sandbox may get other tasks: the moved task's old conversation goes.
    if (sandbox === "kept" && sandboxId !== null && this.store.latestEvent(task.id, "moved-to-chat") !== null) {
      await this.sandboxProvider(task)
        .exec(sandboxId, `rm -rf ${shellQuote(transcriptDir(task.id))}`, { timeoutMs: 30_000, signal: options.signal })
        .catch((error) => this.hooks.log.warn(`remove transcript ${task.id}: ${errorText(error)}`));
    }
    if (sandbox === "deleted" || sandbox === "gone") {
      this.store.expirePreviews(task.id);
      if (sandboxId !== null) this.store.expirePreviewsForSandbox(sandboxId);
    }
    // Closed: the project sources Boat added for its chat go (a kept sandbox's too), unless another open task uses them.
    await this.releaseTaskSources(current);
    this.hooks.changed([task.id]);
    return { task: this.store.get(task.id) ?? updated, sandbox };
  }

  /**
   * Commits on the task's branch that aren't on its base yet: 0 when the
   * sandbox says so, null when it can't tell (stopped, unreachable).
   */
  private async unshippedCommits(task: Task, signal?: AbortSignal, known?: Sandbox): Promise<number | null> {
    const targets = this.shipTargets(task);
    if (task.sandboxId === null || targets.length === 0) return 0;
    try {
      const sandbox = known ?? (await this.sandboxProvider(task).findInfo(task.sandboxId, signal));
      if (sandbox === null) return 0;
      if (!ACTIVE_STATES.has(sandbox.state)) return null;
      // Per repo: commits not on its base, plus 1 when files aren't committed (untracked too).
      const script = targets
        .map(
          (target) =>
            `cd ${shellQuote(target.path)} 2>/dev/null && echo "BOAT_AHEAD $(git rev-list --count ${shellQuote(`origin/${target.baseBranch}`)}..HEAD 2>/dev/null || echo x) $([ -z "$(git status --porcelain 2>/dev/null)" ] && echo clean || echo dirty)" || echo "BOAT_AHEAD x x"`,
        )
        .join("\n");
      const result = await this.sandboxProvider(task).exec(task.sandboxId, script, { timeoutMs: 30_000, signal });
      const rows = [...result.stdout.matchAll(/BOAT_AHEAD (\S+) (\S+)/g)];
      if (rows.length !== targets.length) return null;
      let total = 0;
      for (const row of rows) {
        const count = Number(row[1]);
        if (!Number.isFinite(count) || row[2] === "x") return null;
        total += count + (row[2] === "dirty" ? 1 : 0);
      }
      return total;
    } catch {
      return null;
    }
  }

  /**
   * After a turn of work that ships after approval: note whether anything
   * waits to ship, so Ship is only offered then. Never fails the turn.
   */
  private async noteUnshipped(task: Task, known?: Sandbox): Promise<void> {
    if (task.delivery !== "push" || task.role === "review") return;
    const unshipped = await this.unshippedCommits(task, this.hooks.lifecycle, known);
    // Only for the turn it checked: a newer turn or a close wins.
    this.store.transition(task.id, ["idle", "failed"], { unshipped }, { promptId: task.promptId });
    // The turn after a ship conflict: what changed since the user approved.
    const current = this.store.get(task.id);
    if (current !== null && this.needsComparison(current)) await this.compareSinceApproval(current, known);
  }

  /**
   * A ship stopped on a conflict: keep what the user approved (the task's
   * head and the base it was rebased onto), so the next turn's changes can be
   * shown and approved again. A later attempt replaces it.
   */
  private noteShipConflict(task: Task, message: string, conflict: (ShipConflict & { path: string; baseBranch: string }) | null): void {
    this.store.addEvent(task.id, "ship-conflict", message);
    if (conflict === null || conflict.head === null || conflict.base === null) return;
    this.store.update(task.id, {
      shipApproval: {
        at: new Date().toISOString(),
        turns: task.turns,
        path: conflict.path,
        baseBranch: conflict.baseBranch,
        head: conflict.head,
        base: conflict.base,
        files: conflict.files,
        moreFiles: conflict.moreFiles,
        message,
        changes: null,
      },
    });
    this.hooks.changed([task.id]);
  }

  /** Tasks whose "what changed since you approved" is being worked out: their notice waits for it. */
  private readonly comparing = new Map<string, Promise<void>>();
  /** Turns compared (or tried) since the plugin started, as `<task id>:<turns>`. */
  private readonly compared = new Set<string>();

  /** A finished turn after a ship conflict that hasn't been compared with the approved commits yet. */
  private needsComparison(task: Task): boolean {
    return (
      changedSinceApproval(task) &&
      task.shipApproval!.changes?.turns !== task.turns &&
      (task.status === "idle" || task.status === "failed") &&
      !this.compared.has(`${task.id}:${task.turns}`)
    );
  }

  /**
   * Compare the commits the user approved with the task's commits now, in
   * its sandbox (git range-diff; git diff --stat where that fails). Never
   * fails the turn: what went wrong is kept as the comparison.
   */
  private compareSinceApproval(task: Task, known?: Sandbox): Promise<void> {
    const running = this.comparing.get(task.id);
    if (running !== undefined) return running;
    const approval = task.shipApproval!;
    const work = (async () => {
      let changes: SinceApproval;
      try {
        if (task.sandboxId === null) throw new Error("the task has no sandbox");
        const sandbox = known ?? (await this.sandboxProvider(task).findInfo(task.sandboxId, this.hooks.lifecycle));
        if (sandbox === null) throw new Error("its sandbox is gone");
        if (!ACTIVE_STATES.has(sandbox.state)) throw new Error(`its sandbox is ${sandbox.state}`);
        const result = await this.sandboxProvider(task).exec(task.sandboxId, sinceApprovalScript(approval), { timeoutMs: 60_000, signal: this.hooks.lifecycle });
        changes = parseSinceApproval(result.stdout, task.turns);
      } catch (error) {
        changes = { turns: task.turns, via: "none", text: clip(errorText(error), 300), omitted: 0 };
      }
      // Only onto the same approval and turn: a newer attempt, turn or close wins.
      const current = this.store.get(task.id);
      if (current?.shipApproval?.at !== approval.at || current.turns !== task.turns) return;
      this.store.transition(task.id, ["idle", "failed"], { shipApproval: { ...current.shipApproval, changes } }, { promptId: task.promptId });
      this.hooks.changed([task.id]);
    })()
      .catch((error) => this.hooks.log.warn(`compare ${task.id}: ${errorText(error)}`))
      .finally(() => {
        this.compared.add(`${task.id}:${task.turns}`);
        this.comparing.delete(task.id);
        // The notice that waited for it.
        void this.deliverPending().catch(() => undefined);
      });
    this.comparing.set(task.id, work);
    return work;
  }


  /**
   * Context from other tasks for a new brief: what they did, where the code
   * is, and their reports. Workers share GitHub access, so they can fetch
   * each other's branches and pull requests.
   */
  contextBlock(ids: readonly string[]): string {
    if (ids.length === 0) return "";
    const blocks = ids.map((ref) => {
      const task = this.mustGet(ref);
      const lines = [
        `### ${task.id} (${task.role}, ${task.status}) — ${task.title}`,
        task.repo ? `Repository: ${task.repo}` : null,
        task.branch ? `Branch: ${task.branch}${task.baseBranch ? ` (base ${task.baseBranch})` : ""}` : null,
        task.prUrl ? `Pull request: ${task.prUrl}` : null,
        "",
        "Brief:",
        clip(task.brief, 3000),
        "",
        "Latest report:",
        clip(task.result ?? "(none yet)", 4000),
      ];
      return lines.filter((line) => line !== null).join("\n");
    });
    return `\n\n## Context from related tasks\nOther agents worked on these. Fetch their branches or PRs with git/gh if you need the code.\n\n${blocks.join("\n\n")}`;
  }

  mustGet(idOrPrefix: string): Task {
    const ref = idOrPrefix.trim();
    // A prefix this short would match arbitrary tasks (an empty one matches all).
    if (ref.length < 4) {
      throw new TaskError(`"${idOrPrefix}" is not a task id.`, "task_not_found", "Task ids look like t_1a2b3c4d; run `bb boat task list`.");
    }
    const task = this.store.resolve(ref);
    if (task === null) {
      throw new TaskError(`No task "${idOrPrefix}".`, "task_not_found", "Run `bb boat task list` to see task ids.");
    }
    return task;
  }

  // -------------------------------------------------------------------------
  // Monitoring

  /** One pass over open tasks. Concurrent callers share the same pass. */
  sweep(): Promise<void> {
    if (this.sweeping === null) {
      this.sweeping = this.runSweep().finally(() => {
        this.sweeping = null;
      });
    }
    return this.sweeping;
  }

  /** Anything the monitor still has to watch (turns, idle sandboxes, notices). */
  hasOpenWork(): boolean {
    return this.store.list({ statuses: OPEN_STATUSES, limit: 1 }).length > 0;
  }

  /** A turn is being dispatched or is running: check often. */
  hasActiveWork(): boolean {
    return this.store.list({ statuses: ["starting", "running"], limit: 1 }).length > 0;
  }

  private async runSweep(): Promise<void> {
    const settings = await this.settings();
    const open = this.store.list({ statuses: OPEN_STATUSES, limit: 1000 });
    const now = Date.now();
    // Expired previews stay listed for a week.
    this.store.prunePreviews(new Date(now - 7 * 24 * 3_600_000).toISOString());
    if (now - this.lastRetentionCheck > 3_600_000) {
      this.lastRetentionCheck = now;
      await this.warnBeforeRetention(open, now).catch((error) => this.hooks.log.warn(`retention check: ${errorText(error)}`));
    }

    // "starting" tasks whose dispatch is not running in this process (the
    // server restarted mid-dispatch).
    for (const task of open) {
      if (task.status !== "starting" || this.dispatches.has(task.id)) continue;
      if (now - Date.parse(task.createdAt) < 2 * 60_000) continue;
      const failed = this.store.transition(task.id, ["starting"], {
        status: "failed",
        error: "Dispatch did not finish (the bb server may have restarted). Start the task again.",
        finishedAt: new Date().toISOString(),
      });
      if (failed === null) continue;
      this.store.addEvent(task.id, "failed", "Dispatch did not finish");
      if (failed.sandboxId !== null && failed.ownsSandbox) {
        await this.discardNew(failed.id, failed.sandboxId, failed.runner === "chat" ? failed.hostId : null);
      }
      this.hooks.changed([task.id]);
    }

    const changed: string[] = await this.reconcileMoves(open).catch((error) => {
      this.hooks.log.warn(`move reconcile: ${errorText(error)}`);
      return [];
    });
    await this.sweepProjectSourcesIfDue(now);
    // Worker chats: bb runs them; mirror their state onto the tasks.
    if (this.hooks.chat !== undefined) {
      for (const task of open) {
        if (task.runner !== "chat" || task.threadId === null || task.status === "starting") continue;
        if (await this.syncChat(task, now)) changed.push(task.id);
      }
    }

    const running = open.filter((task) => task.status === "running" && task.runner === "boat" && task.sandboxId !== null);
    const sandboxes = new Map<string, Sandbox>();
    /** Providers whose list failed this sweep: their sandboxes are skipped, never taken for gone. */
    const unlisted = new Set<string>();
    if (running.length > 0 || settings.stopIdleAfterMinutes > 0) {
      try {
        const listed = await this.listSandboxes({ all: true, signal: this.hooks.lifecycle });
        for (const sandbox of listed.sandboxes) {
          sandboxes.set(sandbox.id, sandbox);
          this.observedSandboxStates.set(sandbox.id, sandbox.state);
        }
        // A provider that can't be read: its sandboxes wait for the next sweep.
        for (const { provider, error } of listed.failed) {
          unlisted.add(provider);
          this.hooks.log.warn(`sweep: ${provider} list failed: ${error}`);
        }
      } catch (error) {
        this.hooks.log.warn(`sweep: boat list failed: ${errorText(error)}`);
        if (changed.length > 0) this.hooks.changed(changed);
        await this.deliverPending();
        return;
      }
    }

    const bySandbox = new Map<string, Task[]>();
    for (const task of running) {
      const list = bySandbox.get(task.sandboxId!) ?? [];
      list.push(task);
      bySandbox.set(task.sandboxId!, list);
    }

    for (const [sandboxId, tasks] of bySandbox) {
      let sandbox = sandboxes.get(sandboxId);
      if (sandbox === undefined && unlisted.has(this.sandboxProvider(tasks[0]!).id)) continue;
      if (sandbox === undefined) {
        // `boat list` is paged; ask about this one directly before giving up.
        // Only a real 404 (null) counts as gone; other errors retry next sweep.
        try {
          sandbox = (await this.sandboxProvider(sandboxId).findInfo(sandboxId, this.hooks.lifecycle)) ?? undefined;
        } catch (error) {
          this.hooks.log.warn(`sweep: info ${sandboxId}: ${errorText(error)}`);
          continue;
        }
      }
      if (sandbox === undefined || sandbox.state === "error" || sandbox.state === "cancelled") {
        const reason =
          sandbox === undefined
            ? `Sandbox ${sandboxId} disappeared.`
            : `Sandbox ${sandboxId} is ${sandbox.state}${sandbox.error ? `: ${sandbox.error}` : ""}.`;
        for (const task of tasks) {
          const failed = this.store.transition(
            task.id,
            ["running"],
            { status: "failed", error: reason, finishedAt: new Date().toISOString() },
            { promptId: task.promptId },
          );
          if (failed === null) continue;
          this.store.addEvent(task.id, "failed", reason);
          await this.settleApprovalAfterTurn(failed);
          changed.push(task.id);
        }
        continue;
      }
      let conversations;
      try {
        conversations = await this.sandboxProvider(sandboxId).conversations(sandboxId, this.hooks.lifecycle);
      } catch (error) {
        this.hooks.log.warn(`sweep: conversations ${sandboxId}: ${errorText(error)}`);
        continue;
      }
      for (const task of tasks) {
        const conversation = conversations.find((entry) => entry.id === task.conversationId);
        if (conversation?.running === true) {
          this.settling.delete(task.id);
          continue;
        }
        if (conversation === undefined) {
          // boat can take a moment to list a new conversation.
          if (sandbox.state === "running" || now - Date.parse(task.updatedAt) < 3 * 60_000) continue;
          const reason = `Conversation ${task.conversationId} is missing from sandbox ${sandboxId}.`;
          const failed = this.store.transition(
            task.id,
            ["running"],
            { status: "failed", error: reason, finishedAt: new Date().toISOString() },
            { promptId: task.promptId },
          );
          if (failed === null) continue;
          this.store.addEvent(task.id, "failed", reason);
          this.sizes.afterTurn(failed, { failed: true, sandbox }); // sizes
          await this.settleApprovalAfterTurn(failed);
          changed.push(task.id);
          continue;
        }
        if (await this.collectResult(task, sandbox)) changed.push(task.id);
      }
    }

    if (changed.length > 0) this.hooks.changed(changed);
    await this.deliverPending();
    if (settings.stopIdleAfterMinutes > 0) await this.stopIdleSandboxes(settings, sandboxes, now);
  }

  /** Tasks whose chat turn was seen running since the last follow-up. */
  private readonly chatTurnSeen = new Set<string>();
  /** Worker machines this plugin suspended (bb resumes them on the next message). */
  private readonly suspendedHosts = new Set<string>();

  /** Mirror a worker chat's state onto its task. Returns true when the task changed. */
  private async syncChat(initial: Task, now: number, hint?: ChatHint): Promise<boolean> {
    let task = initial;
    const chat = this.hooks.chat!;
    let state;
    try {
      state = await chat.state(task.threadId!);
    } catch (error) {
      if(task.sandboxProvider==="ownmac" && /disconnect|offline|unreachable|connection|host/i.test(errorText(error)))await this.tellOwnMacDisconnect(task);
      this.hooks.log.warn(`sweep: chat ${task.threadId}: ${errorText(error)}`);
      return false;
    }
    const nowIso = new Date(now).toISOString();
    if (state !== null && state.environmentId !== null && state.environmentId !== task.environmentId) {
      task = this.store.update(task.id, { environmentId: state.environmentId }) ?? task;
    }
    if (state === null || state.archived || hint?.kind === "archived") {
      if (completedReview(task)) {
        await this.settleReview(task, parseReport(task.result!).verdict!);
        return false;
      }
      const macLeases = task.sandboxId ? this.store.macLeases.held(task.sandboxId) : [];
      if (macLeases.length) return this.withMacLock(async () => {
        const current = this.store.get(task.id);
        if (!current || !OPEN_STATUSES.includes(current.status)) return false;
        const outcome = await this.macCloseOutcome(current,this.hooks.lifecycle);
        const closed = this.store.transition(task.id,["running","idle","failed"],{status:"cancelled",finishedAt:nowIso,shipApproval:null,...(current.claudePaidContinuation?{claudePaidContinuation:false,claudePaidContinuationRevoked:true}:{})});
        if (!closed) return false;
        for (const lease of macLeases) {
          this.store.macLeases.resolveTask(lease.id,task.id,outcome,current.turns);
          if (outcome === "unshipped") await this.keepMacLease(lease,this.hooks.lifecycle);
        }
        this.store.addEvent(task.id,"cancelled","The task chat was archived or deleted");
        if (outcome === "unshipped") this.store.addEvent(task.id,"sandbox",`Kept sandbox ${closed.sandboxId}: it holds work that hasn't shipped. Delete it on the Cloud agents page to throw that away.`);
        await this.releaseTaskSources(closed);
        return true;
      });
      // Archived or deleted by hand: the work there is over, and so is its machine.
      const closed = this.store.transition(task.id, ["running", "idle", "failed"], { status: "cancelled", finishedAt: nowIso, shipApproval: null, ...(task.claudePaidContinuation ? { claudePaidContinuation: false, claudePaidContinuationRevoked: true } : {}) });
      if (closed === null) return false;
      this.store.addEvent(task.id, "cancelled", "The task chat was archived or deleted");
      const settings = await this.settings();
      if (settings.deleteSandboxOnClose && await this.holdsUnshippedWork(closed)) {
        this.store.addEvent(task.id, "sandbox", `Kept sandbox ${closed.sandboxId}: it holds work that hasn't shipped. Delete it on the Cloud agents page to throw that away.`);
      } else if (settings.deleteSandboxOnClose) {
        const removed = await this.removeMachineIfUnused(closed);
        if (removed === "deleted" && closed.sandboxId !== null) this.store.expirePreviewsForSandbox(closed.sandboxId);
      }
      await this.releaseTaskSources(closed);
      return true;
    }
    // Queued messages (a follow-up, a provider retry), background agents and
    // bb workflows mean the work isn't over even when the chat reads idle.
    const busy = chatBusy(state);
    if (busy) {
      this.chatTurnSeen.add(task.id);
      if (task.sandboxId !== null) this.observedSandboxStates.set(task.sandboxId, "running");
      if (task.hostId !== null) this.suspendedHosts.delete(task.hostId);
      if (task.status === "running") return false;
      // Someone wrote in the worker chat directly: that's a turn too.
      const started = this.store.transition(task.id, ["idle", "failed"], {
        status: "running",
        promptId: chatTurnMarker(),
        turns: task.turns + 1,
        error: null,
        finishedAt: null,
        notifiedAt: null,
        readyAt: null,
        readyNote: null,
      });
      if (started === null) return false;
      this.store.addEvent(task.id, "turn", "A new turn started in the chat");
      this.markChangedSinceReview(task);
      return true;
    }
    if (completedReview(task)) {
      await this.settleReview(task, parseReport(task.result!).verdict!);
      return false;
    }
    if (task.status !== "running") return false;
    // A follow-up bb hasn't started yet still reads idle. An idle/failed event
    // after the send proves the turn ended; otherwise wait until the chat was
    // seen busy, or a minute passed.
    const sentAt = chatSentAt(task);
    const eventEnded = (hint?.kind === "idle" || hint?.kind === "failed") && (sentAt === null || (hint.at ?? now) >= sentAt);
    if (!eventEnded && !this.chatTurnSeen.has(task.id) && sentAt !== null && now - sentAt < 60_000) return false;
    this.chatTurnSeen.delete(task.id);
    let text = hint?.kind === "idle" && hint.text !== undefined ? (hint.text ?? "") : "";
    if (hint?.kind !== "idle") {
      try {
        text = (await chat.output(task.threadId!)) ?? "";
      } catch (error) {
        this.hooks.log.warn(`sweep: chat output ${task.threadId}: ${errorText(error)}`);
      }
    }
    // bb's output is the chat's last answer: the same text as before means
    // this turn ended without a new one (stopped, interrupted).
    // A chat the plugin just opened (a move to a chat, a handover to the other
    // agent) has no answer of its own yet: its first one is new even when it
    // repeats the latest report.
    const fresh = text.trim() !== "" && (this.firstTurnInChat(task) || text.trim() !== (task.result ?? "").trim());
    const guard = { promptId: task.promptId };
    if (state.status === "error" || hint?.kind === "failed") {
      const reason = hint?.error?.trim() || (fresh ? text.trim().split("\n").at(-1) ?? "" : "");
      const disconnected=task.sandboxProvider==="ownmac" && /disconnect|offline|unreachable|connection (?:lost|closed)|host.*(?:lost|gone)/i.test(reason);
      if (disconnected) await this.tellOwnMacDisconnect(task);
      // bb's error text may say "limit" in many ways; the chat's answer counts only when all of it is a harness limit notice.
      const notice = fresh && isHarnessLimitNotice(text);
      if (!disconnected && (USAGE_LIMIT_PATTERN.test(hint?.error ?? "") || notice) && (await this.chatFailover(task, reason || "usage limit", noticeError(hint?.error, notice ? text : null)))) return true;
      // A provider Bad Request right after a steer: one automatic retry, and no notice while it runs.
      const retry = disconnected ? "none" : await this.retryAfterSteer(task, now);
      if (retry === "retried") return true;
      if (retry === "wait") return false;
      const retryNote = retry === "tried" ? " An automatic retry was already tried." : retry === "unsent" ? " The automatic retry couldn't be sent." : "";
      const error = `The task chat stopped with an error${reason ? `: ${clip(reason, 300)}` : "."} Open the chat to see why.${retryNote}`;
      const failed = this.store.transition(
        task.id,
        ["running"],
        { status: "failed", error, result: fresh ? clipResult(text) : task.result, finishedAt: nowIso },
        guard,
      );
      if (failed === null) return false;
      if (fresh) this.recordEvidence(task.id, text);
      this.store.addEvent(task.id, "failed", error);
      this.sizes.afterTurn(failed, { failed: true }); // sizes
      await this.noteUnshipped(failed);
      await this.settleApprovalAfterTurn(failed);
      return true;
    }
    const report = fresh ? parseReport(text) : { status: null, verdict: null };
    const prUrl = (fresh ? extractPrUrl(text) : null) ?? task.prUrl;
    // The plugin wakes the dispatching thread with a [boat] notice now that the
    // turn is recorded (notifiedAt stays empty for deliverPending).
    const done = this.store.transition(
      task.id,
      ["running"],
      {
        status: "idle",
        result: fresh ? clipResult(text) : "(The turn ended without a new message.)",
        prUrl,
        error: null,
        finishedAt: nowIso,
      },
      guard,
    );
    if (done === null) return false;
    if (fresh) {
      this.recordEvidence(task.id, text);
      await this.hostReportedPreview(done, text);
    }
    this.store.addEvent(
      task.id,
      "finished",
      [
        fresh ? "Turn finished" : "Turn ended without a new message",
        report.verdict ? `verdict ${report.verdict}` : report.status ? `status ${report.status}` : null,
        prUrl && prUrl !== task.prUrl ? `PR ${prUrl}` : null,
      ]
        .filter(Boolean)
        .join(" · "),
    );
    if (task.role === "review" && task.parentTaskId !== null && report.verdict !== null) {
      await this.settleReview(done, report.verdict);
    }
    // A turn that ended without a new message may have been cut short (sizes).
    this.sizes.afterTurn(done, { failed: !fresh });
    await this.noteUnshipped(done);
    await this.settleApprovalAfterTurn(done);
    return true;
  }

  /** "Claude is at 97% of its 5-hour limit (resets 18:40 UTC)": where an agent stands, from a usage reading (window unknown when it names none). */
  private limitStatus(provider: Provider, quotas: ReadonlyMap<Provider, AgentQuota>): string {
    const reading = quotas.get(provider);
    return reading === undefined ? `${AGENT_NAME[provider]} is near a usage limit (window unknown)` : readingText(provider, reading);
  }

  /**
   * Which window an agent ran out: what bb's failure events and the usage readings say, then the
   * provider's own error text if it names the window outright. Never the agent's answer.
   */
  private async limitWindowOf(provider: Provider, providerError: string | null): Promise<LimitWindow> {
    const reading = (await this.hooks.quotas?.read().catch(() => undefined))?.get(provider);
    const known = reading !== undefined && (reading.blockedUntil !== undefined || reading.usedPercent >= 100) ? readingWindow(reading) : UNKNOWN_WINDOW;
    return mergeWindows(known, classifyProviderError(providerError?.slice(0, 1000)));
  }

  /** A worker chat hit a usage limit: the other agent continues in a new chat in the same workspace. */
  private async chatFailover(task: Task, reason: string, providerError: string | null): Promise<boolean> {
    if (!this.canAutomaticallyFailover(task)) return false;
    const settings = await this.settings();
    // With one agent there's nobody to hand over to.
    if (!settings.autoFailover || onlyAgent(settings.agents) !== null) return false;
    if (this.store.events(task.id, 1).at(-1)?.kind === "failover") return false;
    const next: Provider = task.provider === "claude" ? "codex" : "claude";
    const window = await this.limitWindowOf(task.provider, providerError);
    if (settings.relay.paidClaudeFallback) {
      try { await this.assertSubscriptionRoom(next, { settings, runner: "chat", projectId: task.boatProject, repo: task.repo }); } catch { return false; }
    }
    const tier = isTier(task.tier) ? task.tier : null;
    const choice = tier === null ? null : choiceFor(settings.modelTiers, tier, next);
    const model = agentModel("chat", next, choice?.model ?? defaultModelFor(next, settings));
    const reasoningEffort = choice?.effort ?? null;
    // What the stopped agent was working on: this turn's start (a failover hands the same turn over).
    const start = this.store.events(task.id, 200).filter((event) => HANDOVER_TURN_STARTS.has(event.kind)).at(-1) ?? null;
    // The first turn after a move only reads up: the next agent does that instead, from the old conversation.
    const fromBoat = start?.kind === "moved-to-chat";
    const lastFollowup =
      start?.kind === "followup" ? start.text : start?.kind === "followup-switch" ? start.text.replace(/^\([a-z]+ → [a-z]+\) /, "") : null;
    if (!this.canAutomaticallyFailover(task)) return false;
    const marker = chatTurnMarker();
    const claimed = this.store.transition(
      task.id,
      ["running"],
      { provider: next, model, reasoningEffort, promptId: marker, turns: task.turns + 1 },
      { promptId: task.promptId },
    );
    if (claimed === null) return false;
    try {
      const threadId = await this.openHandoverChat(task, { provider: next, model, reasoningEffort, tier, why: fromBoat ? "from-boat" : "usage-limit", message: lastFollowup });
      this.store.update(task.id, { threadId });
      // The old chat must not resume (bb may retry it after the reset) in the same checkout.
      await this.hooks.chat!.stop(task.threadId!).catch(() => undefined);
      await this.hooks.chat!.archive(task.threadId!).catch(() => undefined);
      this.store.addEvent(
        task.id,
        "failover",
        `${limitHitText(task.provider, window)}; continued on ${AGENT_NAME[next]} · ${modelLine(tier, model, reasoningEffort, null)} in @thread:${threadId}. ${limitAdvice(task.provider, window)} (${clip(reason.split("\n")[0] ?? "", 200)})`,
      );
      return true;
    } catch (error) {
      this.hooks.log.warn(`chat failover ${task.id}: ${errorText(error)}`);
      this.store.transition(
        task.id,
        ["running"],
        { provider: task.provider, model: task.model, reasoningEffort: task.reasoningEffort, promptId: task.promptId, turns: task.turns },
        { promptId: marker },
      );
      return false;
    }
  }

  /** Read the final answer of the task's last turn and record it. Returns true when the task changed. */
  private async collectResult(task: Task, sandbox: Sandbox): Promise<boolean> {
    if (task.sandboxId === null || task.conversationId === null) return false;
    let events;
    try {
      events = await this.sandboxProvider(task).events(task.sandboxId, task.conversationId, this.hooks.lifecycle);
    } catch (error) {
      this.hooks.log.warn(`sweep: events ${task.id}: ${errorText(error)}`);
      return false;
    }
    const status = promptStatus(events, task.promptId);
    const terminal = status === "finished" || status === "failed" || status === "interrupted";
    if (!terminal) {
      // The conversation list and the event log can disagree for a moment;
      // a turn that stays unfinished on a sandbox that is not working was
      // cut off (the sandbox stopped mid-turn).
      if (sandbox.state === "running") return false;
      const firstSeen = this.settling.get(task.id);
      if (firstSeen === undefined) {
        this.settling.set(task.id, Date.now());
        return false;
      }
      if (Date.now() - firstSeen < SETTLE_MS) return false;
    }
    const text = finalResponse(events, task.promptId) ?? "";
    if (status === "finished" && !/=== (REPORT|REVIEW) ===/.test(text)) {
      // boat can record "finished" before the last reply lands; give a
      // report-less answer one more look before accepting it.
      const firstSeen = this.settling.get(task.id);
      if (firstSeen === undefined) {
        this.settling.set(task.id, Date.now());
        return false;
      }
      if (Date.now() - firstSeen < SETTLE_MS) return false;
    }
    this.settling.delete(task.id);
    const failedEvent = events.filter((event) => event.type === "prompt" && event.status === "failed").at(-1);
    const nowIso = new Date().toISOString();
    const guard = { promptId: task.promptId };
    // A failed turn whose error mentions limits, or a failed or "finished" turn
    // whose whole answer is a harness limit notice (Claude Code prints one).
    // An answer that only mentions a limit never counts.
    const notice = (status === "finished" || status === "failed") && isHarnessLimitNotice(text);
    const limitHit = (status === "failed" && USAGE_LIMIT_PATTERN.test(failedEvent?.error ?? "")) || notice;
    if (limitHit) {
      if ((await this.settings()).relay.paidClaudeHeadless) await this.hooks.usageRefused?.(task.provider);
      const switched = await this.failover(
        task,
        `${failedEvent?.error ?? ""}\n${text}`.trim(),
        // A harness notice that is the turn's whole answer is the provider's wording, so it may name the window; any other answer never does.
        noticeError(failedEvent?.error, notice ? text : null),
      );
      if (switched !== null) return true;
    }
    if (status === "failed") {
      const reason = failedEvent?.error ?? "The agent turn failed (harness or credential error).";
      const updated = this.store.transition(
        task.id,
        ["running"],
        { status: "failed", error: clip(reason, 4000), result: text === "" ? task.result : clipResult(text), finishedAt: nowIso },
        guard,
      );
      if (updated === null) return false;
      if (text !== "") this.recordEvidence(task.id, text);
      this.store.addEvent(task.id, "failed", reason);
      this.sizes.afterTurn(updated, { failed: true, sandbox }); // sizes
      await this.noteUnshipped(updated, sandbox);
      await this.settleApprovalAfterTurn(updated);
      return true;
    }
    const cutOff = !terminal;
    const prUrl = extractPrUrl(text) ?? task.prUrl;
    const report = parseReport(text);
    const updated = this.store.transition(
      task.id,
      ["running"],
      {
        status: "idle",
        result: clipResult(text || "(The agent finished without a final message.)"),
        prUrl,
        error: cutOff
          ? `${CUT_OFF_ERROR} (sandbox ${sandbox.state}). Send a follow-up to continue.`
          : status === "interrupted"
            ? "The turn was interrupted."
            : null,
        finishedAt: nowIso,
      },
      guard,
    );
    if (updated === null) return false;
    this.recordEvidence(task.id, text);
    if (status === "finished") await this.hostReportedPreview(updated, text);
    const summary = [
      cutOff ? "Turn cut off" : status === "interrupted" ? "Turn interrupted" : "Turn finished",
      report.verdict ? `verdict ${report.verdict}` : report.status ? `status ${report.status}` : null,
      prUrl && prUrl !== task.prUrl ? `PR ${prUrl}` : null,
    ]
      .filter(Boolean)
      .join(" · ");
    this.store.addEvent(task.id, "finished", summary);
    if (task.role === "review" && task.parentTaskId !== null && report.verdict !== null) {
      await this.settleReview(updated, report.verdict);
    }
    this.sizes.afterTurn(updated, { failed: cutOff, interrupted: status === "interrupted", sandbox }); // sizes
    await this.noteUnshipped(updated, sandbox);
    await this.settleApprovalAfterTurn(updated);
    return true;
  }

  /**
   * The agent hit a subscription usage limit: continue the same conversation
   * with the other agent (boat hands over the transcript). One switch per turn.
   */
  private async failover(task: Task, reason: string, providerError: string | null): Promise<Task | null> {
    if (!this.canAutomaticallyFailover(task)) return null;
    const settings = await this.settings();
    if (!settings.autoFailover || onlyAgent(settings.agents) !== null || task.sandboxId === null || task.conversationId === null) return null;
    const last = this.store.events(task.id, 1).at(-1);
    if (last?.kind === "failover") return null;
    const next: Provider = task.provider === "claude" ? "codex" : "claude";
    const window = await this.limitWindowOf(task.provider, providerError);
    if (settings.relay.paidClaudeFallback) {
      try { await this.assertSubscriptionRoom(next, { settings, runner: "boat", projectId: task.boatProject, repo: task.repo }); } catch { return null; }
    }
    // Same tier on the other agent; without a tier, its configured default.
    const tier = isTier(task.tier) ? task.tier : null;
    const choice = tier === null ? null : choiceFor(settings.modelTiers, tier, next);
    // boat conversations take boat's ids and stop at max.
    const model = agentModel("boat", next, choice?.model ?? defaultModelFor(next, settings));
    const reasoningEffort = boatEffort(choice?.effort ?? null);
    const release = this.claim(task.sandboxId);
    try {
      await this.ensureRunning(task.sandboxId, this.hooks.lifecycle);
      if (!this.canAutomaticallyFailover(task)) return null;
      const dispatch = await this.sandboxProvider(task).prompt({
        sandboxId: task.sandboxId,
        conversationId: task.conversationId,
        provider: next,
        model,
        reasoningEffort,
        signal: this.hooks.lifecycle,
        prompt: `# Continue the task\n\nThe previous agent (${task.provider}) stopped because it hit a usage limit. You are taking over the same task in the same workspace with the full conversation so far. Check the current state (git status, git log, tests), then continue from where it stopped and finish the task as originally briefed, including the final report block.${tier === "deep" ? `\n\n## Working mode\n${deepMode(next)}` : ""}`,
      });
      const updated = this.store.transition(
        task.id,
        ["running"],
        { provider: next, model: dispatch.model ?? model, reasoningEffort, promptId: dispatch.promptId, turns: task.turns + 1 },
        { promptId: task.promptId },
      );
      if (updated === null) {
        await this.sandboxProvider(task).interrupt(task.sandboxId, task.conversationId).catch(() => undefined);
        return null;
      }
      this.store.addEvent(
        task.id,
        "failover",
        `${limitHitText(task.provider, window)}; continued on ${AGENT_NAME[next]} · ${modelLine(tier, dispatch.model ?? model, reasoningEffort, null)}. ${limitAdvice(task.provider, window)} (${clip(reason.split("\n")[0] ?? "", 200)})`,
      );
      return updated;
    } catch (error) {
      this.hooks.log.warn(`failover ${task.id}: ${errorText(error)}`);
      return null;
    } finally {
      release();
    }
  }

  /**
   * Tell dispatching threads about finished turns they have not heard about.
   * Driven by stored state, so a failed send or a restart is retried on the
   * next sweep instead of leaving an orchestrator waiting.
   */
  deliverPending(): Promise<void> {
    if (this.delivering === null) {
      this.delivering = this.runDelivery().finally(() => {
        this.delivering = null;
      });
    }
    return this.delivering;
  }

  private async runDelivery(): Promise<void> {
    const byThread = new Map<string, Task[]>();
    for (const task of this.store.pendingNotifications()) {
      const list = byThread.get(task.orchestratorThreadId!) ?? [];
      list.push(task);
      byThread.set(task.orchestratorThreadId!, list);
    }
    for (const [threadId, all] of byThread) {
      // A preview still being hosted, a memory check, or what changed since a
      // ship's approval: the notice goes out with them, on the next pass.
      const list = all.filter((task) => {
        if (this.needsComparison(task)) void this.compareSinceApproval(task);
        return !this.comparing.has(task.id) && !this.hostingPreviews.has(task.id) && !this.sizes.holds(task.id);
      });
      if (list.length === 0) continue;
      try {
        await this.hooks.notify({ threadId, tasks: list });
        const at = new Date().toISOString();
        for (const task of list) this.store.update(task.id, { notifiedAt: at });
      } catch (error) {
        if (!(error instanceof DeliveryDeferred)) this.hooks.log.warn(`notify ${threadId}: ${errorText(error)}`);
      }
    }
  }

  /** Worker machine → since when the idle stop sees background work there (its limit counts from then). */
  private readonly backgroundSince = new Map<string, number>();

  /** `boat ps` readings per sandbox: the busy programs (by executable name), reused a few minutes. */
  private readonly processChecks = new Map<string, { at: number; busy: string[]; verdict: Computing }>();

  /**
   * Processes a headless task's finished agent left are still computing
   * there (`boat ps`): "busy" when the same program was busy in two
   * readings a few minutes apart (a build's compiler processes come and
   * go, so by program, not pid); "maybe" after a first busy reading, until
   * the next one decides. Unknown counts as "no".
   */
  async processesBusy(sandboxId: string, now = Date.now()): Promise<Computing> {
    const cached = this.processChecks.get(sandboxId);
    if (cached !== undefined && now - cached.at < PROCESS_CHECK_MS) return cached.verdict;
    const sample = await this.sandboxProvider(sandboxId).processes(sandboxId, this.hooks.lifecycle).catch(() => null);
    const busy = [...new Set(busyProcesses(sample).map((entry) => programName(entry.command)))];
    const again = cached !== undefined && now - cached.at < 4 * PROCESS_CHECK_MS && busy.some((name) => cached.busy.includes(name));
    const verdict: Computing = busy.length === 0 ? "no" : again ? "busy" : "maybe";
    this.processChecks.set(sandboxId, { at: now, busy, verdict });
    for (const [id, entry] of this.processChecks) if (now - entry.at > 4 * PROCESS_CHECK_MS) this.processChecks.delete(id);
    return verdict;
  }

  /**
   * Work the plugin's own records don't show runs on a worker machine: a
   * chat at work there (any thread), a queued message, or background work.
   * Unknown counts as busy. (Not for headless sandboxes: see processesBusy.)
   */
  private async machineBusy(tasks: Task[]): Promise<boolean> {
    const hostId = tasks.find((task) => task.runner === "chat" && task.hostId !== null)?.hostId ?? null;
    if (hostId === null || this.hooks.chat === undefined) return false;
    const activity = await this.hooks.chat.machineActivity(hostId).catch(() => null);
    return activity === null || activity.turns || activity.waiting || hasWork(activity.background);
  }

  /** Stop plugin-created sandboxes whose tasks have all been waiting for a while. */
  private async stopIdleSandboxes(settings: BoatSettings, sandboxes: Map<string, Sandbox>, now: number): Promise<void> {
    const threshold = settings.stopIdleAfterMinutes * 60_000;
    // Worker chat machines: suspend through bb once every task on them has waited long enough.
    if (this.hooks.chat !== undefined) {
      const byHost = new Map<string, Task[]>();
      for (const task of this.store.list({ statuses: OPEN_STATUSES, limit: 1000 })) {
        if (task.sandboxSystem === "macos" || (task.sandboxId && this.store.macLeases.held(task.sandboxId).length)) continue;
        if (task.runner !== "chat" || task.hostId === null) continue;
        byHost.set(task.hostId, [...(byHost.get(task.hostId) ?? []), task]);
      }
      for (const [hostId, tasks] of byHost) {
        if (this.suspendedHosts.has(hostId)) continue;
        // A turn runs: background work after it is new work (its 12 hours start over).
        if (tasks.some((task) => task.status === "running" || task.status === "starting")) {
          this.backgroundSince.delete(hostId);
          continue;
        }
        // A wake, ship or dispatch holds the sandbox right now.
        if (tasks.some((task) => task.sandboxId !== null && this.claims.has(task.sandboxId))) continue;
        // A live preview the user hasn't looked at yet keeps the machine on.
        if (tasks.some((task) => task.sandboxId !== null && this.hasLivePreview(task.sandboxId))) continue;
        if (now - Math.max(...tasks.map((task) => Date.parse(task.updatedAt))) < threshold) continue;
        const sandbox = tasks[0]!.sandboxId === null ? undefined : sandboxes.get(tasks[0]!.sandboxId);
        if (sandbox !== undefined && sandbox.state !== "idle") continue;
        // The task's chats (an extra one the user opened, a reviewer) may still be at work.
        const chats = [...new Set(tasks.flatMap((task) => this.store.chatThreads(task.id)))];
        let busy = false;
        for (const threadId of chats) {
          const state = await this.hooks.chat.state(threadId).catch(() => null);
          if (state !== null && !state.archived && ((state.status !== "idle" && state.status !== "error") || state.queued > 0 || state.backgroundAgents > 0 || (state.workflows ?? 0) > 0)) {
            busy = true;
            break;
          }
        }
        if (busy) {
          this.backgroundSince.delete(hostId);
          continue;
        }
        // So may every other chat on the machine (a workflow's, one bb started),
        // and work left running in the background (background commands, bb
        // workflows, child chats).
        let activity;
        try {
          activity = await this.hooks.chat.machineActivity(hostId);
        } catch (error) {
          // bb couldn't say: no stop on a guess.
          this.hooks.log.warn(`idle stop ${hostId}: ${errorText(error)}`);
          continue;
        }
        if (activity.turns || activity.waiting) {
          this.backgroundSince.delete(hostId);
          continue;
        }
        // Background work keeps it on, up to the keeper's limit from when the idle stop first saw it.
        const background = hasWork(activity.background);
        if (!background) this.backgroundSince.delete(hostId);
        else {
          const since = this.backgroundSince.get(hostId) ?? now;
          this.backgroundSince.set(hostId, since);
          if (now - since < KEEP_LIMIT_MS) continue;
        }
        try {
          await this.hooks.chat.suspendMachine(hostId);
          this.suspendedHosts.add(hostId);
          this.backgroundSince.delete(hostId);
          this.hooks.machineSuspended?.(hostId, background);
          const hours = Math.round(KEEP_LIMIT_MS / 3_600_000);
          for (const task of tasks) {
            this.store.addEvent(
              task.id,
              "sandbox-stopped",
              background
                ? `Machine suspended: ${describeWork(activity.background)} had been running in the background for ${hours} hours, the most the plugin keeps a sandbox on for it. bb resumes it on the next message.`
                : `Machine suspended after ${settings.stopIdleAfterMinutes} idle minutes; bb resumes it on the next message.`,
            );
          }
          this.hooks.changed(tasks.map((task) => task.id));
        } catch (error) {
          this.hooks.log.warn(`suspend ${hostId}: ${errorText(error)}`);
        }
      }
    }
    const idle = this.store.list({ statuses: ["idle", "failed"], limit: 1000 });
    const seen = new Set<string>();
    for (const task of idle) {
      const sandboxId = task.sandboxId;
      if (task.sandboxSystem === "macos" || (sandboxId && this.store.macLeases.held(sandboxId).length)) continue;
      if (sandboxId === null || seen.has(sandboxId) || this.claims.has(sandboxId)) continue;
      seen.add(sandboxId);
      const sandbox = sandboxes.get(sandboxId);
      if (sandbox === undefined || sandbox.state !== "idle") continue;
      if (!this.store.pluginOwnsSandbox(sandboxId)) continue;
      if (this.hasLivePreview(sandboxId)) continue;
      const tasks = this.store.liveSandboxTasks(sandboxId);
      // bb manages machines of worker chats (it suspends idle ones itself).
      if (tasks.some((entry) => entry.runner === "chat")) continue;
      if (tasks.some((entry) => entry.status === "running" || entry.status === "starting")) {
        this.backgroundSince.delete(sandboxId);
        continue;
      }
      const latest = Math.max(...tasks.map((entry) => Date.parse(entry.updatedAt)));
      if (now - latest < threshold) continue;
      // Processes the finished agent left computing (a build, tests) keep it on, up to
      // the keeper's limit. A first busy reading waits for the next one to decide.
      const computing = await this.processesBusy(sandboxId, now);
      if (computing === "maybe") continue;
      if (computing === "busy") {
        const since = this.backgroundSince.get(sandboxId) ?? now;
        this.backgroundSince.set(sandboxId, since);
        if (now - since < KEEP_LIMIT_MS) continue;
      }
      this.backgroundSince.delete(sandboxId);
      try {
        await this.trimBeforeStop(sandboxId, this.hooks.lifecycle, sandboxes.get(sandboxId)?.state);
        await this.sandboxProvider(sandboxId).stop(sandboxId, this.hooks.lifecycle);
        const hours = Math.round(KEEP_LIMIT_MS / 3_600_000);
        for (const entry of tasks) {
          this.store.addEvent(
            entry.id,
            "sandbox-stopped",
            computing === "busy"
              ? `Sandbox stopped: processes the agent started had been computing for ${hours} hours, the most the plugin keeps a sandbox on for them. It resumes on follow-up.`
              : `Sandbox stopped after ${settings.stopIdleAfterMinutes} idle minutes; it resumes on follow-up.`,
          );
        }
        if (computing === "busy") this.hooks.processesStopped?.(sandboxId, now);
        else this.hooks.sandboxStopped?.(sandboxId);
        this.hooks.changed(tasks.map((entry) => entry.id));
      } catch (error) {
        this.hooks.log.warn(`idle stop ${sandboxId}: ${errorText(error)}`);
      }
    }
  }
}
