import { createTeamRuntime, describeTeamSetupError } from "./src/team/runtime.ts";
import { createOwnMacProvider } from "./src/providers/ownmac/provider.ts";
import { MONTHLY_MACS_TAG } from "./contract-monthly-macs.ts";
import { monthlyMacPrices } from "./src/monthly-macs.ts";
import { createCredentialSource, createAgentRouteCheck } from "./src/credentials.ts";
import { createRentedMachineScope } from "./src/rented-machine-scope.ts";
import { createProviderRecovery } from "./src/provider-recovery.ts";
import { ScalewayApi } from "./src/providers/scaleway/api.ts";
import { ScalewayKeys } from "./src/providers/scaleway/ssh.ts";
import { createScalewayProvider } from "./src/providers/scaleway/provider.ts";
import { registerSandboxMachine } from "./src/providers/machine.ts";
// bb-plugin-boat — run coding agents in boat.dev cloud sandboxes and
// orchestrate them from bb threads.
//
// The plugin shells out to the `boat` CLI on the machine that runs the bb
// server (where the user is logged in to boat), keeps a task registry in its
// own SQLite database, watches running tasks in a background service, and
// posts a message into the dispatching thread when a worker finishes a turn.
import { maintainLeasesAndKeepAwake } from "./src/lease-maintenance.ts";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from "zod";
import { PROVIDERS_TAG, TAGS } from "./contract.ts";
import { BoatApi, parseBranchList } from "./src/providers/boat/api.ts";
import { BoatCli, resolveBoatBinary } from "./src/providers/boat/cli.ts";
import { buildCli } from "./src/cli.ts";
import { registerBoatMachine } from "./src/providers/boat/machine.ts";
import { createBoatProvider } from "./src/providers/boat/provider.ts";
import { createSandboxKeeper } from "./src/providers/boat/keeper.ts";
import { createProviderRegistry } from "./src/providers/registry.ts";
import { InstaboxCli, resolveInstaboxBinary } from "./src/providers/instabox/cli.ts";
import { InstaboxRest, apiUrl as instaboxApiUrl } from "./src/providers/instabox/api.ts";
import { INSTABOX_PROVIDER_ID, createInstaboxProvider } from "./src/providers/instabox/provider.ts";
import { createInstaboxSetup, instaboxPreflight } from "./src/providers/instabox/setup.ts";
import { registerInstaboxMachine } from "./src/providers/instabox/machine.ts";
import { createInstaboxKeeper } from "./src/providers/instabox/keeper.ts";
import { defineProviderSecrets } from "./src/provider-settings.ts";
import { providerStates } from "./src/provider-status.ts";
import type { MachineType } from "./src/providers/types.ts";
import { createWatchdog, type QueuedRow, type Watchdog } from "./src/watchdog.ts";
import { notificationText } from "./src/format.ts";
import { DEFAULT_TASKS_BEFORE_ASKING, isOrchestratorMetadata, orchestratorInstructions, projectInstructions } from "./src/orchestrator.ts";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { createChatRunner } from "./src/chat.ts";
import { ChatRecoveryStore, createChatRecovery } from "./src/chat-recovery.ts";
import { GOAL_EVENT_TYPES, type TurnEventRow } from "./src/steer-retry.ts";
import { createConnectCheck } from "./src/connect.ts";
import { createRepoFileReader, ghStatus } from "./src/github.ts";
import { ProjectStore, landing, parseOrchestratorProject } from "./src/projects.ts";
import { ProtocolStore } from "./src/protocol.ts";
import { createQuotaReader } from "./src/quota.ts";
import { DEFAULT_LIMIT_MS, PROVIDER_OF_ID, createLimitTracker, limitFromErrorText, limitFromTurnFailure, limitWindowFromErrorText, limitWindowFromTurnFailure, type TurnFailure } from "./src/limits.ts";
import { createEvidenceSource, parseEvidenceSource } from "./src/evidence.ts";
import { CLI_MISSING_STATUS, createBoatSetup, effectiveAgents, parseAgentsSetting, type SetupSettings } from "./src/providers/boat/setup.ts";
import { runnersFor } from "./src/settings.ts";
import { createMigratingSettingsStore } from "./src/settings-store.ts";
import { createAttentionNotifications, type AttentionNotifications } from "./src/attention-notifications.ts";
import { MODEL_TIERS_KEY } from "./src/runtime.ts";
import { parseTierMap } from "./src/tiers.ts";
import { registerRpc } from "./src/rpc.ts";
import { mergeTaskPullRequest, registerMergeRpc } from "./src/merge.ts";
import { AutoShip, autoProjectFor } from "./src/auto-ship.ts";
import { ShipJobs } from "./src/ship-jobs.ts";
import { CheckProposals } from "./src/check-proposals.ts";
import { registerAutoShipRpc } from "./src/auto-ship-rpc.ts";
import { TurnOrigins } from "./src/turn-origins.ts";
import { getPullRequest, ghApi, markPullRequestReady } from "./src/github.ts";
import { registerStartQueueRpc } from "./src/start-queue-rpc.ts";
import { registerNativeReviews } from "./src/native-review.ts";
import { nativeStart, adoptNativeChat } from "./src/native-start.ts";
import { createRuntime, type Runtime } from "./src/runtime.ts";
import { PaidResumeStore, bbMachineReader, bbResumeThreads, createPaidResume, createPaidResumeTimer, mayBeLimitStop, type TurnFailedPayload } from "./src/paid-resume.ts";
import { BoatService, DeliveryDeferred, type BoatSettings, type Notification } from "./src/service.ts";
import { TaskStore, type Provider } from "./src/store.ts";
import { TOOL_NAMES, registerTools } from "./src/tools.ts";
import { WakePacer, kvWakeStorage } from "./src/wake-pacer.ts";
import { WAKE_EVENT, createWakeGuard } from "./src/wake-retry.ts";
import { threadsOnMachine } from "./src/activity.ts";
import { createBbUpdater } from "./src/bb-update.ts";
import { prefetchBbFiles } from "./src/bb-prefetch.ts";
import { createLoginQuieter } from "./src/login-scripts.ts";
import { createSandboxWaker, type SandboxWaker } from "./src/sandbox-wake.ts";
import { RETRY_CONSENT_METHOD, createResetPacing, retryConsentContract, type LimitFailure } from "./src/reset-pacing.ts";

const REALTIME_CHANNEL = "boat-changed";
/** bb thread states with a turn under way. */
const BUSY_THREAD = new Set(["active", "starting", "pending", "stopping"]);
/** How often the relay checks usage (the readings refresh about this often). */
const RELAY_INTERVAL_MS = 60_000;
/** Tries to remove a withdrawn row that bb grouped with newer input, and the wait between them after the first. */
const RELEASE_ROUNDS = 10;
const RELEASE_RETRY_MS = 30_000;
/** The longest a group with newer input waits on a withdrawn row's removal; after that it goes out, stale row included. */
const GROUP_HOLD_MS = 2 * 60_000;
/** How often running turns are checked (waiting tasks: once a minute; task chats also react to bb's events). */
const POLL_INTERVAL_MS = 15_000;
/** After a chat stops at a limit, give provider-retry and the limit tracker a moment before a paid resume check. */
const STOP_CHECK_DELAY_MS = 5_000;
/** How often the paid Claude resume looks for chats stopped at a limit (its own timer, apart from the monitor's loop). */
const PAID_RESUME_INTERVAL_MS = 60_000;

/** Abortable sleep that cleans up its listener either way. */
function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) return resolve();
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

export default async function plugin(bb: BbPluginApi) {
  // bb's settings list plus the plugin's own settings, read and written as one.
  const settings = await createMigratingSettingsStore(bb);

  // Storage
  bb.storage.migrate(bb.storage.database(), TaskStore.migrations());
  const store = new TaskStore(() => bb.storage.database());
  const projects = new ProjectStore(() => bb.storage.database());

  // boat CLI
  const cli = new BoatCli(async () => resolveBoatBinary((await settings.get()).boatPath));
  const boat = new BoatApi(cli);
  // Instabox: its CLI and API get the key from bb's secret settings (src/provider-settings.ts).
  const providerSecrets = await defineProviderSecrets(bb);
  const instaboxCli = new InstaboxCli(async () => resolveInstaboxBinary((await settings.get()).instaboxPath), () => providerSecrets.instaboxKey());
  const instaboxRest = new InstaboxRest({ key: () => providerSecrets.instaboxKey() });
  const instaboxGithubScope = createRentedMachineScope({ provider: "instabox", kv: bb.storage.kv, read: async () => ({ enabled: Boolean(await providerSecrets.rentedMachineGithubToken()), key: await providerSecrets.instaboxKey(), project: instaboxApiUrl() }) });
  const instaboxScopeNotice = () => bb.log.warn("Instabox GitHub delivery is blocked; check the API-key fingerprint and re-enable the GitHub-token setting if intended.");
  providerSecrets.onGithubTokenPresenceChange(enabled => { void instaboxGithubScope.tokenPresenceChanged(enabled).catch(instaboxScopeNotice); });
  providerSecrets.onInstaboxKeyChange(() => { void instaboxGithubScope.configurationChanged("key").catch(instaboxScopeNotice); });
  // Check lazily: Linux Instabox tasks still use OrgSecrets, and other
  // providers do not require an Instabox account to deliver credentials.
  const instaboxCredentials = createCredentialSource({ githubToken: () => providerSecrets.rentedMachineGithubToken(), assertDeliveryAllowed: instaboxGithubScope.assertAllowed, agentAvailable: createAgentRouteCheck(bb, createConnectCheck(bb, { cacheMs: 0 })) });
  const instabox = createInstaboxProvider(instaboxCli, instaboxRest, { credentials: instaboxCredentials, assertCredentialTransport: instaboxGithubScope.assertIdentity, ledger: store.macLeases, enabled: () => instaboxOn, keyPresent: () => providerSecrets.instaboxKeyPresent(), secrets: async () => (await settings.get()).instaboxSecrets });
  const githubScope = createRentedMachineScope({ kv: bb.storage.kv, read: async () => ({ enabled: Boolean(await providerSecrets.rentedMachineGithubToken()), key: await providerSecrets.scalewayKey(), project: (await settings.get()).scalewayProjectId }) });
  const scopeNotice = () => bb.log.warn("Rented-machine GitHub delivery is blocked; check the Scaleway key/project fingerprint and re-enable the GitHub-token setting if intended.");
  providerSecrets.onGithubTokenPresenceChange(enabled => { void githubScope.tokenPresenceChanged(enabled).catch(scopeNotice); });
  providerSecrets.onScalewayKeyChange(() => { void githubScope.configurationChanged("key").catch(scopeNotice); });
  settings.onChange(keys => { if (keys.includes("scalewayProjectId")) void githubScope.configurationChanged("project").catch(scopeNotice); });
  await githubScope.assertAllowed().catch(scopeNotice);
  const machineCredentials = createCredentialSource({ githubToken: () => providerSecrets.rentedMachineGithubToken(), assertDeliveryAllowed: githubScope.assertAllowed, agentAvailable: createAgentRouteCheck(bb, createConnectCheck(bb, { cacheMs: 0 })) });
  let ownMacTargetChanged:(()=>Promise<void>)|undefined;
  const ownmac = await createOwnMacProvider({ config: () => settings.get(), kv: bb.storage.kv, onTargetChanged:async()=>{await ownMacTargetChanged?.();}, taskState:id=>{const tasks=store.liveSandboxTasks(id);if(tasks.some(task=>["starting","running"].includes(task.status)))return "running";if(tasks.length)return "idle";return store.sandboxTasks(id).length?"closed":null;}, credentials: createCredentialSource({ githubToken: () => providerSecrets.rentedMachineGithubToken(), agentAvailable: createAgentRouteCheck(bb, createConnectCheck(bb, { cacheMs: 0 })) }) });
  let ownMacOn = (await settings.get()).ownMacEnabled;
  settings.onChange(keys => { void settings.get().then(async values => { ownMacOn = values.ownMacEnabled; if(keys.includes("ownMacAlias"))await ownmac.ownMacStatus!(true); }).catch(()=>bb.log.warn("Your Mac settings need a connection test.")); });
  const scaleway = createScalewayProvider({ credentials: machineCredentials, api: new ScalewayApi({ key: () => providerSecrets.scalewayKey(), config: async () => { const values = await settings.get(); return { projectId: values.scalewayProjectId, zone: values.scalewayZone }; } }), keys: new ScalewayKeys(join(dirname(bb.storage.database().name), "scaleway-keys")), ledger: store.macLeases });
  scaleway.configured = async () => Boolean((await settings.get()).scalewayProjectId) || providerSecrets.scalewayKeyPresent();
  let scalewayOn = Boolean((await settings.get()).scalewayProjectId);
  settings.onChange(() => { void settings.get().then(values => { scalewayOn = Boolean(values.scalewayProjectId); }); });
  let instaboxOn = (await settings.get()).instaboxEnabled;
  // Sandbox providers: boat.dev, the default; Instabox while it's turned on and its key stored (src/providers/registry.ts).
  const sandboxProviders = createProviderRegistry([createBoatProvider(boat, { cli }), instabox, scaleway, ownmac], {
    isEnabled: (provider) => provider.id === "ownmac" ? ownMacOn : provider.id === "scaleway" ? scalewayOn && providerSecrets.scalewayKeyPresent() : provider.id !== INSTABOX_PROVIDER_ID || (instaboxOn && providerSecrets.instaboxKeyPresent()),
  });
  const instaboxSetup = createInstaboxSetup({ cli: instaboxCli, turnedOn: async () => (await settings.get()).instaboxEnabled, keyPresent: () => providerSecrets.instaboxKeyPresent() });
  // Worker chats and cloud orchestrators need bb Connect.
  const connect = createConnectCheck(bb);

  /** What the setup checks need from the settings. */
  async function setupSettings(): Promise<SetupSettings> {
    const values = await settings.get();
    const custom = (() => {
      try {
        return parseEvidenceSource(values.evidenceUploader)?.kind === "github";
      } catch {
        return false;
      }
    })();
    const list = projects.list();
    return {
      agents: parseAgentsSetting(values.agents),
      environment: values.environment,
      projectEnvironments: list.map((project) => project.environment).filter((name): name is string => name !== null && name !== ""),
      // Task chats are possible: for every repo, or for projects that run tasks as chats.
      connectNeeded: values.workers === "all" || (values.workers === "projects" && list.some((project) => project.workerMode === "chat")),
      ghNeeded: custom || list.some((project) => project.protocolPath !== null),
    };
  }

  // Setup checks: read-only boat commands, cached about a minute.
  const setup = createBoatSetup(cli, async () => (await settings.get()).boatPath, {
    settings: setupSettings,
    connect,
    repoAccess: () => store.latestRepoAccess(),
    gh: () => ghStatus(),
    startedWithoutCli: () => initialBinary === null,
  });

  async function readSettings(): Promise<BoatSettings & { pushNotifications: boolean }> {
    const values = await settings.get();
    // Auto-detect: the agents boat.dev has for the environment new sandboxes use.
    const agentsSetting = parseAgentsSetting(values.agents);
    const detected = agentsSetting === "auto" ? await setup.detectedAgents(values.environment).catch(() => null) : null;
    return {
      boatPath: values.boatPath,
      environment: values.environment,
      machineType: values.machineType as MachineType,
      orchestratorMachineType: values.orchestratorMachineType as MachineType,
      implementProvider: values.implementProvider as Provider,
      preferClaudeForDesign: values.preferClaudeForDesign,
      implementModel: values.implementModel,
      reviewProvider: values.reviewProvider as Provider,
      reviewModel: values.reviewModel,
      reasoningEffort: values.reasoningEffort === "default" ? "" : values.reasoningEffort,
      sandboxTtlHours: values.sandboxTtlHours,
      maxActiveSandboxes: values.maxActiveSandboxes,
      stopIdleAfterMinutes: values.stopIdleAfterMinutes,
      macHandBackMarginMinutes: values.macHandBackMarginMinutes,
      macIdleNoticeMinutes: values.macIdleNoticeMinutes,
      freeSlotsWhenFull: values.freeSlotsWhenFull,
      deleteSandboxOnClose: values.deleteSandboxOnClose,
      reviewSandbox: values.reviewSandbox as BoatSettings["reviewSandbox"],
      workerInstructions: values.workerInstructions,
      evidenceUploader: values.evidenceUploader,
      autoFailover: values.autoFailover,
      agents: effectiveAgents(agentsSetting, detected),
      agentsSetting,
      notConnectedAgents: agentsSetting === "auto" ? setup.lastMissingAgents(values.environment) : [],
      cloudOrchestratorFullAccess: values.cloudOrchestratorFullAccess,
      extraProtectedBranches: parseBranchList(values.extraProtectedBranches),
      tasksBeforeAsking: values.tasksBeforeAsking,
      modelTiers: parseTierMap(await bb.storage.kv.get<unknown>(MODEL_TIERS_KEY)),
      // How tasks run: chats possible at all (workerMode), and for repos outside your projects.
      ...runnersFor(values.workers),
      sidebarLayout: values.sidebarLayout === "pinned" || values.sidebarLayout === "plain" ? values.sidebarLayout : "sections",
      relay: {
        enabled: values.relayEnabled,
        preferred: values.relayPreferred === "codex" ? "codex" : "claude",
        switchAtPercent: values.relaySwitchAt,
        switchBackBelowPercent: Math.min(values.relaySwitchBackBelow, values.relaySwitchAt - 5),
        quietMinutes: values.relayQuietMinutes,
        paidClaudeFallback: values.paidClaudeFallback,
        paidClaudeHeadless: values.paidClaudeHeadless,
        resumeStoppedChats: values.resumeStoppedChats,
      },
      avoidExtraUsage: values.avoidExtraUsage,
      pushNotifications: values.pushNotifications,
    };
  }

  // The shared orchestrator protocol lives next to data.db, so it can be
  // edited in Settings or in any editor.
  const databaseFile = bb.storage.database().name;
  const pluginDir = databaseFile && databaseFile !== ":memory:" ? dirname(databaseFile) : join(tmpdir(), "bb-plugin-boat");
  const protocol = new ProtocolStore(join(pluginDir, "orchestrator-protocol.md"));

  // Without the CLI nothing works: say how to install it (a reload or a settings save clears this).
  const initialBinary = resolveBoatBinary((await settings.get()).boatPath);
  if (initialBinary === null) bb.status.needsConfiguration(CLI_MISSING_STATUS);

  const lifecycle = new AbortController();
  bb.onDispose(() => lifecycle.abort());
  /** The bb machine providers registered at this load. */
  const registeredMachines = new Set<string>();

  let wakeMonitor: () => void = () => undefined;
  let attentionNotifications: AttentionNotifications | null = null;

  // Bumped by every change, including the ones only held in memory (a sandbox
  // state seen, a retry, Check again): caches key on it (Your move).
  let generation = 0;
  function changed(): void {
    generation++;
    bb.rpc.experimental_invalidate(["boat:team", TAGS.tasks, TAGS.sandboxes, TAGS.overview, TAGS.projects, TAGS.protocol, TAGS.relay, TAGS.setup, TAGS.settings, PROVIDERS_TAG, MONTHLY_MACS_TAG]);
    bb.realtime.publish(REALTIME_CHANNEL, null);
    void attentionNotifications?.flush();
  }
  // A settings change (here, from bb's settings page or the CLI) refreshes open UIs.
  settings.onChange(() => changed());
  settings.onChange((keys) => {
    if (!keys.includes("instaboxEnabled") && !keys.includes("instaboxPath")) return;
    void settings.get().then((values) => {
      instaboxOn = values.instaboxEnabled;
      void instaboxSetup.status({ force: true }).catch(() => undefined);
      changed();
    });
  });
  providerSecrets.onChange(() => {
    void instaboxSetup.status({ force: true }).catch(() => undefined);
    changed();
  });

  /**
   * A phone/desktop notice through bb's push-notifications plugin. Turn
   * notices follow the "Push notifications" setting; the relay's rare ones
   * (an orchestrator moved, both agents near their limits) always go out.
   */
  async function pushNotice(title: string, body: string, options: { threadId?: string; always?: boolean } = {}): Promise<void> {
    if (!options.always && !(await readSettings()).pushNotifications) return;
    const threadId = options.threadId;
    await bb.sdk.plugins
      .callRpc({
        pluginId: "push-notifications",
        method: "notifications.send",
        input: { title, body, ...(threadId ? { threadId } : {}) },
        outputSchema: z.object({ ok: z.literal(true) }).passthrough(),
      })
      .catch((error: unknown) => bb.log.warn(`push notification failed: ${String(error)}`));
  }

  // Agents that hit a usage limit (from failed turns) read as full until it lifts.
  const limits = createLimitTracker(bb.storage.kv);
  // Each agent's usage, from the Account Pooler or the providers' own readings.
  const quotas = createQuotaReader(bb, { limits: () => limits.active(), limitWindows: () => limits.windows() });
  // Set once the runtime exists (notices wait while an orchestrator is handed over).
  let runtimeRef: Runtime | null = null;
  // Set once the watchdog exists (it keeps the note a worker gets after a stop).
  let watchdogRef: Watchdog | null = null;
  // GitHub files through this machine's `gh` login (project rules, the evidence uploader).
  const readRepoFile = createRepoFileReader();

  async function notify({ threadId, tasks: listed }: Notification): Promise<void> {
    let thread: { deletedAt?: number | null; archivedAt?: number | null; status?: string; thread?: { status?: string } };
    try {
      thread = (await bb.sdk.threads.get({ threadId })) as typeof thread;
    } catch (error) {
      // A thread that no longer exists can't be told; count it as delivered.
      if (/not[ _]found|404/i.test(error instanceof Error ? error.message : String(error))) return;
      throw error;
    }
    if (thread.deletedAt || thread.archivedAt) return;
    // An orchestrator being handed over gets no notices; its successor gets them.
    if (runtimeRef !== null && (await runtimeRef.isHandingOver(threadId))) throw new DeliveryDeferred(threadId);
    // A chat in the middle of a turn hears about it when the turn ends (thread.idle
    // delivers): a notice queued now could arrive after the chat closed the task.
    if (BUSY_THREAD.has(thread.status ?? thread.thread?.status ?? "")) throw new DeliveryDeferred(threadId);
    // Only turns still waiting: a task closed in the meantime needs no notice.
    const tasks = listed
      .map((task) => service.store.get(task.id) ?? task)
      .filter((task) => task.status === "idle" || task.status === "failed");
    if (tasks.length === 0) return;
    await bb.sdk.threads.send({
      threadId,
      mode: "queue-if-active",
      originPluginId: bb.pluginId,
      input: [
        {
          type: "text",
          text: notificationText(
            tasks,
            (taskId) => service.store.events(taskId, 30),
            (taskId) => service.store.latestEvent(taskId, "evidence")?.text ?? null,
            (taskId) => service.previewNoticeFor(taskId),
          ),
          mentions: [],
        },
      ],
    });
    await attentionNotifications?.flush();
  }

  // Sandbox wakes: one limiter for every wake (at most 2 a minute account-wide, a pause after a failure,
  // and the hold on the plugin's own wakes after one of them failed), and Boat's own later retry while
  // boat.dev is still restoring a disk.
  const wakePacer = new WakePacer({ storage: kvWakeStorage(bb.storage.kv), log: (line) => bb.log.warn(line) });
  const wakes = createWakeGuard({
    pacer: wakePacer,
    kv: bb.storage.kv,
    boat: sandboxProviders.default,
    store,
    orchestratorOn: async (hostId) => {
      const current = store.orchestratorThreadIds().current;
      return (await threadsOnMachine(bb, hostId)).map((row) => row.id).find((id): id is string => id !== undefined && current.has(id)) ?? null;
    },
    // A move checks that no chat there is mid-turn.
    threadsOn: (hostId) => threadsOnMachine(bb, hostId),
    resumeHost: (hostId) => bb.sdk.hosts.experimental_resume({ hostId } as never),
    changed: () => changed(),
    log: (line) => bb.log.warn(line),
    // A node that keeps failing a disk: move the sandbox (test fork first), or ask.
    moves: { forkCheck: true },
  });

  const chatRunner = createChatRunner(bb);
  const service = new BoatService(sandboxProviders, store, {
    wakes,
    settings: readSettings,
    lifecycle: lifecycle.signal,
    changed,
    notify,
    log: { info: (message) => bb.log.info(message), warn: (message) => bb.log.warn(message), debug: (message) => bb.log.debug(message) },
    chat: chatRunner,
    // Clear all's archives (git bundles) live with the plugin's own data; with no data folder (a database in memory), nowhere durable, so none.
    archiveDir: databaseFile && databaseFile !== ":memory:" ? join(pluginDir, "archives") : null,
    // Tests answer preview checks without the network.
    ...(process.env.BOAT_PLUGIN_PREVIEW_CHECK ? { checkPreview: async () => process.env.BOAT_PLUGIN_PREVIEW_CHECK as "up" | "down" | "unknown" } : {}),
    quotas,
    usageRefused: provider => limits.record(provider, Date.now() + DEFAULT_LIMIT_MS),
    connect,
    // Each provider's own checks: Instabox's for work there, boat's otherwise.
    preflight: (input) => ["scaleway", "ownmac"].includes(input.provider ?? "") ? Promise.resolve() : (input.provider === INSTABOX_PROVIDER_ID ? instaboxPreflight(instaboxSetup) : setup.preflight(input)),
    machineProviders: () => registeredMachines,
    // Sandbox sizes: the projects' sizes, the plan's sizes (never waiting unless fresh), and plain messages to chats.
    projects: () => projects.list(),
    sizePlan: async (options) => (await setup.reading({ force: options?.fresh === true }).catch(() => null))?.plan?.machineTypes ?? null,
    sizePlanNow: () => setup.peek()?.facts.plan?.machineTypes ?? null,
    tell: (threadId, text) => runtimeRef?.tellOrchestrator(threadId, text) ?? Promise.resolve(),
    resumeNote: {
      peek: (taskId) => watchdogRef?.noteFor(taskId) ?? Promise.resolve(null),
      sent: (taskId) => watchdogRef?.noteSent(taskId) ?? Promise.resolve(),
    },
    machineSuspended: (hostId, underWork) => watchdogRef?.planned(hostId, underWork),
    sandboxStopped: (sandboxId) => watchdogRef?.planned(sandboxId, false),
    processesStopped: (sandboxId, at) => void watchdogRef?.headlessStopped({ sandboxId, stoppedAt: at, how: "idle-stop" }).catch(() => undefined),
    evidence: createEvidenceSource(readRepoFile, undefined, (error, at) =>
      bb.log.warn(`evidence uploader: GitHub refresh failed (${error instanceof Error ? error.message : String(error)}); installing the copy from ${new Date(at).toISOString()}`),
    ),
    repoWorkerMode: (repo) => {
      const lower = repo.toLowerCase();
      const owners = projects.list().filter((project) => project.repos.some((entry) => entry.repo.toLowerCase() === lower));
      if (owners.length === 0) return null;
      // In two projects with different settings, the careful one wins.
      return owners.some((project) => project.workerMode === "boat") ? "boat" : "chat";
    },
    autoDelivery: (task) => autoProjectFor(projects.list(), task) !== null,
    repoDelivery: (repo, baseBranch) => {
      const lower = repo.toLowerCase();
      const owners = projects.list().filter((project) => project.repos.some((entry) => entry.repo.toLowerCase() === lower && entry.baseBranch === baseBranch));
      if (owners.length === 0) return null;
      // The stricter one wins: if any project ships this repo's base after approval, workers only commit.
      return owners.some((project) => landing(project) === "push") ? "push" : "pr";
    },
    repoBaseBranches: (repo) => {
      // Every project with this repo protects its base branch and its own protected branches.
      const lower = repo.toLowerCase();
      return projects
        .list()
        .filter((project) => project.repos.some((entry) => entry.repo.toLowerCase() === lower))
        .flatMap((project) => [
          ...project.repos.filter((entry) => entry.repo.toLowerCase() === lower).map((entry) => entry.baseBranch),
          ...project.protectedBranches,
        ]);
    },
    projectReviewer: (projectId, repo) => {
      const own = projectId === null ? null : projects.get(projectId);
      return (own ?? (repo === null ? null : projects.forRepo(repo)))?.reviewer ?? null;
    },
    projectInstructions: (projectId, repo) => {
      // The task's project, else every project with its repo.
      const own = projectId === null ? null : projects.get(projectId);
      if (own !== null) return own.instructions.trim() ? [own.instructions.trim()] : [];
      if (repo === null) return [];
      const lower = repo.toLowerCase();
      const texts = projects
        .list()
        .filter((project) => project.repos.some((entry) => entry.repo.toLowerCase() === lower))
        .map((project) => project.instructions.trim())
        .filter((text) => text !== "");
      return [...new Set(texts)];
    },
  });

  // A chat's queue, failed turn and retries, and the machine it runs on (the paid resume and `bb boat sandbox wake`).
  const resumeThreads = bbResumeThreads(bb, (threadId, text) => runtimeRef?.tellOrchestrator(threadId, text) ?? Promise.resolve(), { error: (line) => bb.log.error(line) });
  const machineReader = {
    ...bbMachineReader(bb, (hostId) => chatRunner.machineState(hostId), async (sandboxId) => (await service.sandboxProvider(sandboxId).findInfo(sandboxId))?.state ?? null),
    // Only boat.dev's sandboxes take a slot of its wake pacer.
    sandboxPaced: (sandboxId: string) => service.sandboxProvider(sandboxId).caps.pacedWakes === true,
  };
  // Chats stopped at a usage limit continue once paid Claude is available (its own timer, below).
  const paidResume = createPaidResume({
    threads: resumeThreads,
    store: new PaidResumeStore(() => bb.storage.database()),
    machines: machineReader,
    // Its wakes take a slot from the wake pacer, claimed for the machine; one that failed sets the hold.
    wakes: wakePacer,
    tasks: {
      get: (taskId) => service.store.get(taskId),
      byThread: (threadId) => service.store.byThread(threadId),
      failedHeadless: () => service.store.list({ statuses: ["failed"], limit: 500 }).filter((task) => task.runner === "boat"),
      addEvent: (taskId, kind, text) => {
        service.store.addEvent(taskId, kind, text);
        changed();
      },
      continueHeadless: async (taskId, text) => {
        await service.followup(taskId, text);
      },
    },
    projects: () => projects.list(),
    orchestrators: () => service.store.orchestrators().map((row) => ({ threadId: row.threadId, projectId: row.projectId })),
    held: async (threadId) => {
      if (service.store.orchestratorThreadIds().former.has(threadId)) return "a former orchestrator (another chat took over)";
      return (await runtimeRef?.isHandingOver(threadId)) ? "being handed over to another agent" : null;
    },
    log: { info: (line) => bb.log.info(line), warn: (line) => bb.log.warn(line), error: (line) => bb.log.error(line) },
    sleep: (ms) => sleep(ms, lifecycle.signal),
  });

  // `bb boat sandbox wake` (made below, once bb's safe update exists).
  let sandboxWaker: SandboxWaker | null = null;
  const runtime = createRuntime({
    bb,
    service,
    projects,
    protocol,
    readRepoFile,
    quotas,
    connect,
    settings,
    paidResume,
    sandboxWaker: () => sandboxWaker,
    // Relay progress and reset waits stay in-chat; only task needs-you/ready pushes are sent.
    notifyUser: async () => undefined,
    setup,
    providers: {
      onChange: listener => providerSecrets.onChange(listener),
      states: (options) =>
        providerStates(
          {
            registry: sandboxProviders,
            projects: () => projects.list(),
            machines: () => registeredMachines,
            boatSetup: setup,
            instabox: { setup: instaboxSetup, keyPresent: () => providerSecrets.instaboxKeyPresent() },
          },
          options,
        ),
      instabox: (options) => instaboxSetup.status(options),
      keyPresent: (providerId) => (providerId === "scaleway" ? providerSecrets.scalewayKeyPresent() : providerId === INSTABOX_PROVIDER_ID ? providerSecrets.instaboxKeyPresent() : null),
    },
    changed,
    generation: () => generation,
    wake: () => wakeMonitor(),
  });
  runtimeRef = runtime;
  ownMacTargetChanged=()=>service.deliverOwnMacTargetNotice();
  void service.deliverOwnMacTargetNotice().catch(()=>bb.log.warn("Your Mac target-change notice is waiting for chat delivery."));
  // The paid Claude resume: its own timer, one pass at a time, so it never holds up the monitor's loop or the relay.
  const paidTimer = createPaidResumeTimer(
    async () => {
      for (const action of await runtime.paidResumeCheck()) bb.log.info(`relay ${action.threadId}: ${action.kind} (${action.reason})`);
    },
    { intervalMs: PAID_RESUME_INTERVAL_MS, delayMs: STOP_CHECK_DELAY_MS, signal: lifecycle.signal, onError: (error) => bb.log.warn(`paid resume failed: ${error instanceof Error ? error.message : String(error)}`) },
  );
  const nativeReviews = registerNativeReviews(runtime);
  attentionNotifications = createAttentionNotifications({
    kv: bb.storage.kv,
    enabled: async (kind) => {
      const values = await settings.get();
      return values.pushNotifications && (kind === "ready" ? values.notifyReady : kind === "needs-you" ? values.notifyNeedsYou : kind === "progress" ? values.notifyProgress : true);
    },
    decisions: () => store.decisions({ statuses: ["open"], limit: 1000 }),
    tasks: () => store.list({ statuses: ["idle", "failed"], limit: 1000 }),
    status: (task) => service.publicStatus(task),
    stopped: () => lifecycle.signal.aborted,
    failed: (error) => bb.log.warn(`attention notification: ${String(error)}`),
    async send(notice) {
      const result = await bb.sdk.plugins.callRpc({
        pluginId: "push-notifications",
        method: "notifications.send",
        input: { title: notice.title, body: notice.body, threadId: notice.threadId },
        outputSchema: z.object({ ok: z.literal(true), channels: z.array(z.enum(["web", "desktop", "mobile"])) }).passthrough(),
      });
      if (result.channels.length === 0) throw new Error("No notification channel accepted the notice.");
    },
  });
  // A guarded ship or merge about to run under the owner's approval (its
  // 30-second hold) always notifies their devices, like the relay's rare
  // notices: it's the chance to cancel an action that can't be undone.
  runtime.notify = (notice) => pushNotice(notice.title, notice.body, { threadId: notice.threadId, always: true });

  bb.cli.register(buildCli(runtime));
  // Before bb's setup on a resumed sandbox: read bb's files first, and update bb there in a fresh prefix.
  const prepareHost = createBbUpdater({
    boat: sandboxProviders.default,
    kv: bb.storage.kv,
    // The server's own bb-app version: what its machines run (bb's setup installs the server's build).
    serverVersion: async () => (await bb.sdk.system.version({ signal: AbortSignal.timeout(5_000) })).currentVersion,
    prefetch: (sandboxId, request, signal) => prefetchBbFiles(service.sandboxProvider(sandboxId), sandboxId, request, { signal, log: (line) => bb.log.info(line) }),
    tell: (sandboxId, text) => {
      const tasks = store.liveSandboxTasks(sandboxId);
      for (const task of tasks) store.addEvent(task.id, WAKE_EVENT, text);
      if (tasks.length > 0) changed();
    },
    log: (line) => bb.log.warn(line),
    info: (line) => bb.log.info(line),
  });
  registerBoatMachine(bb, { boat, cli, service, settings: readSettings, setup, setupSettings, connect, wakes, prepareHost });
  registeredMachines.add("boat-sandbox");
  registerSandboxMachine(bb, scaleway, { service, settings: readSettings, availability: async () => {
    if (!sandboxProviders.get("scaleway")) return { status: "setup-required", message: "Add the Scaleway secret key in bb secrets and set its project ID in Harbormaster settings." };
    const state = await connect().catch(() => null);
    return state?.state === "off" ? { status: "setup-required", message: "Turn on bb Connect for Scaleway task chats." } : { status: "available" };
  } });
  registeredMachines.add(scaleway.machine!.id);
  registerSandboxMachine(bb, ownmac, {service,settings:readSettings,availability:async()=>{
    const state=await ownmac.ownMacStatus!();
    return state.status === "Available" ? {status:"available"} : {status:"setup-required",message:state.status};
  }});
  registeredMachines.add(ownmac.machine!.id);
  // Instabox machines for task chats, when it's on at load (turning it on later needs a reload for these).
  let keepInstaboxAwake: (() => Promise<void>) | null = null;
  if (instaboxOn) {
    registerInstaboxMachine(bb, { provider: instabox, service, settings: readSettings, setup: instaboxSetup, connect });
    registeredMachines.add(instabox.machine!.id);
    keepInstaboxAwake = createInstaboxKeeper(bb, { rest: instaboxRest, signal: lifecycle.signal, log: (line) => bb.log.warn(line) });
  }
  // A stuck sandbox and its chat back in one go, composed from the wake pacer and guard, the login
  // scripts, bb's safe update and the chat retries above (src/sandbox-wake.ts).
  sandboxWaker = createSandboxWaker({
    boat: sandboxProviders.default,
    kv: bb.storage.kv,
    // A wake runs under the plugin's lifetime, not the CLI's request: the call waits 90 s, then it goes on.
    lifecycle: lifecycle.signal,
    notify: (threadId, text) => runtime.tellOrchestrator(threadId, text),
    tell: (sandboxId, text, options) => {
      const tasks = options?.closedToo === true ? store.sandboxTasks(sandboxId) : store.liveSandboxTasks(sandboxId);
      for (const task of tasks) store.addEvent(task.id, WAKE_EVENT, text);
      if (tasks.length > 0) changed();
    },
    bringUp: (sandboxId, signal, wake) => service.bringUp(sandboxId, signal, wake),
    providerOf: (sandboxId) => service.sandboxProvider(sandboxId),
    pacer: wakePacer,
    guard: wakes,
    quietLogins: createLoginQuieter(sandboxProviders.default, (line) => bb.log.warn(line)),
    updateBb: prepareHost,
    serverVersion: async () => (await bb.sdk.system.version({ signal: AbortSignal.timeout(5_000) })).currentVersion,
    tasks: {
      resolve: (id) => store.resolve(id),
      liveSandboxTasks: (id) => store.liveSandboxTasks(id),
      sandboxTasks: (id) => store.sandboxTasks(id),
      // The plugin's records first, else the chat's own metadata (a worker chat carries its task id).
      forThread: async (threadId) => {
        const known = store.byThread(threadId);
        if (known !== null) return known;
        const raw = (await bb.sdk.threads.getPluginMetadata({ threadId, pluginId: bb.pluginId } as never).catch(() => null)) as { metadata?: unknown; taskId?: unknown } | null;
        const metadata = (raw !== null && typeof raw === "object" && "metadata" in raw ? raw.metadata : raw) as { taskId?: unknown } | null;
        return typeof metadata?.taskId === "string" ? store.get(metadata.taskId) : null;
      },
      hostForSandbox: (id) => store.hostForSandbox(id),
    },
    // A pending provider retry is cancelled by withdrawing its queued row, confirmed by bb's queue.
    threads: { ...resumeThreads, cancelRetry: (threadId, queuedMessageId) => chatRunner.withdraw(threadId, queuedMessageId) },
    machines: {
      hostOf: (environmentId) => machineReader.hostOf(environmentId),
      sandboxOf: async (hostId) => {
        const resource = (await bb.experimental_machines.getResource(hostId).catch(() => null)) as { sandboxId?: unknown } | null;
        return typeof resource?.sandboxId === "string" ? resource.sandboxId : null;
      },
      // A machine bb couldn't read makes the lookup fail, not read as "none".
      hostFor: (sandboxId) => chatRunner.findMachine(sandboxId, { strict: true }),
      host: (hostId) => chatRunner.machineState(hostId),
      resume: (hostId) => chatRunner.resumeMachine(hostId),
      threadsOn: (hostId) => threadsOnMachine(bb, hostId),
    },
    log: (line) => bb.log.info(line),
  });
  // A wake cut off between its stop and its start (a reload): the sandbox is started again.
  void sandboxWaker.recover().catch((error: unknown) => bb.log.warn(`sandbox wake recovery failed: ${error instanceof Error ? error.message : String(error)}`));

  // A usage limit's reset: Boat's chats go on without waking every sandbox at once.
  const resets = createResetPacing({
    isBoatChat: (threadId) => store.byThread(threadId) !== null || store.orchestratorThreadIds().current.has(threadId),
    decision: (threadId) =>
      bb.sdk.plugins.callRpc({ pluginId: "provider-retry", method: "decision.get", input: { threadId }, outputSchema: z.unknown(), signal: AbortSignal.timeout(5_000) } as never),
    retry: (args) => bb.sdk.threads.retry(args),
    queuedRetry: async (threadId) => {
      const rows = (await bb.sdk.threads.queuedMessages.list({ threadId } as never)) as unknown;
      return Array.isArray(rows) ? rows.some((row) => (row as { payload?: { kind?: unknown } } | null)?.payload?.kind === "retry") : null;
    },
    kv: bb.storage.kv,
    // The shared wake pacing: the pacer's next slot, and the hold after a wake the plugin made failed.
    nextWakeAt: () => wakePacer.nextWakeAt({ held: true }),
    log: (line) => bb.log.info(line),
  });
  void resets.load();
  // bb 0.49 asks the sender before retrying a failed turn (0.50 doesn't ask: the dispatch hook paces it there).
  bb.rpc.register(
    retryConsentContract,
    { [RETRY_CONSENT_METHOD]: (input) => resets.consent(input) },
    { experimental_discoverable: true, experimental_description: "Harbormaster declines a usage-limit retry of a chat it runs and resumes it itself after the reset, paced. Everything else is allowed." },
  );
  bb.events.on("turn.failed", (payload: unknown) => {
    void resets.failed(payload as LimitFailure).catch((error: unknown) => bb.log.warn(`reset resume: ${error instanceof Error ? error.message : String(error)}`));
  });
  // Auto delivery: the owner's standing policy, its guard, audit, kill switches and Undo.
  runtime.turnOrigins = new TurnOrigins();
  runtime.autoShip = new AutoShip({
    db: () => bb.storage.database(),
    projects,
    service,
    notify: (notice) => runtime.notify?.(notice) ?? Promise.resolve(),
    changed: () => runtime.changed(),
    warn: (message) => bb.log.warn(message),
    github: { pullRequest: getPullRequest, markReady: markPullRequestReady, api: ghApi },
    merge: (id, facts, signal, guard, approval) => mergeTaskPullRequest(runtime, id, facts, signal, guard, approval),
  });
  // Ships on their way: one per task, those that run the checks in the background, and a restart's leftovers reported.
  runtime.ships = new ShipJobs({
    db: () => bb.storage.database(),
    lifecycle: lifecycle.signal,
    task: (id) => store.get(id),
    tell: (threadId, text) => runtime.tellOrchestrator(threadId, text),
    failed: (task, reason, by, since) => runtime.autoShip?.shipFailed(task, reason, by, since),
    event: (taskId, kind, text) => {
      store.addEvent(taskId, kind, text);
    },
    shipped: (taskId, since) => {
      const shipped = store.latestEvent(taskId, "shipped");
      return shipped !== null && Date.parse(shipped.at) >= Date.parse(since) ? shipped.text : null;
    },
    changed: () => runtime.changed(),
    warn: (message) => bb.log.warn(message),
  });
  // A project's own checks change only with the owner's approval of a proposal (src/check-proposals.ts).
  runtime.checkProposals = new CheckProposals({
    db: () => bb.storage.database(),
    projects,
    notify: (notice) => runtime.notify?.(notice) ?? Promise.resolve(),
    tellChief: async (text) => {
      const engine = runtime.team?.engine;
      const chief = engine?.enabled() ? engine.chief() : null;
      if (!chief?.homeThreadId) return null;
      await runtime.tellOrchestrator(chief.homeThreadId, text);
      return chief.name;
    },
    changed: () => runtime.changed(),
    warn: (message) => bb.log.warn(message),
  });
  runtime.team = createTeamRuntime(runtime);
  await runtime.team.prepare().catch((error:unknown)=>bb.log.warn(`Team setup needs attention: ${describeTeamSetupError(error)}`));
  registerTools(runtime);
  registerRpc(runtime);
  registerMergeRpc(runtime);
  registerAutoShipRpc(runtime);
  registerStartQueueRpc(runtime);
  // A ship the last run left unfinished (a restart cut it off): its chat and Your move hear "interrupted, ship again".
  runtime.ships.recoverSoon();

  // Tasks at once before asking, for the instructions (bb asks for them synchronously).
  let tasksBeforeAsking = await settings
    .get()
    .then((values) => values.tasksBeforeAsking)
    .catch(() => DEFAULT_TASKS_BEFORE_ASKING);
  settings.onChange((keys) => {
    if (!keys.includes("tasksBeforeAsking")) return;
    void settings
      .get()
      .then((values) => {
        tasksBeforeAsking = values.tasksBeforeAsking;
      })
      .catch(() => undefined);
  });

  // Orchestrator threads get the Harbormaster tools, the playbook skill, and standing
  // instructions; every thread can use the general `boat` skill and CLI.
  bb.agents.configure((context) => {
    const team = runtime.team?.configure(context.thread.id, context.pluginMetadata, tasksBeforeAsking);
    if (team) return { tools: [...team.tools, ...(isOrchestratorMetadata(context.pluginMetadata) ? TOOL_NAMES : [])], skills: ["boat", "boat-team", ...(isOrchestratorMetadata(context.pluginMetadata) ? ["boat-orchestrator"] : [])], instructions: team.instructions };
    if (isOrchestratorMetadata(context.pluginMetadata)) {
      return {
        tools: [...TOOL_NAMES],
        skills: ["boat", "boat-orchestrator"],
        // bb caps instructions at 4096 characters; the full protocol comes from boat_protocol.
        instructions: `${orchestratorInstructions(tasksBeforeAsking)}${context.pluginMetadata.continuationGoal ? "\n- A goal was carried into this chat. Read boat_goal or boat_protocol after compaction; preserve its scope, state and original budget. This is not native goal scheduling." : ""}${projectInstructions(parseOrchestratorProject(context.pluginMetadata.project))}`.slice(0, 4096),
      };
    }
    // Another chat in a worker's workspace learns where it is and who else works there.
    const workspace = context.environment?.id ? service.workspaceInstructions(context.environment.id, context.thread.id) : null;
    return workspace ? { tools: [], skills: ["boat"], instructions: workspace.slice(0, 4096) } : { tools: [], skills: ["boat"] };
  });

  // Worker chats: react to bb's thread events at once (the monitor's poll is the backstop).
  const onThread = (kind: "idle" | "failed" | "active" | "archived") => (payload: unknown) => {
    const event = payload as { thread?: { id?: string; updatedAt?: unknown }; lastAssistantText?: string | null; error?: string | null };
    const threadId = event.thread?.id;
    if (typeof threadId !== "string") return;
    const at = typeof event.thread?.updatedAt === "number" ? event.thread.updatedAt : null;
    void adoptNativeChat(threadId, runtime)
      .then(() => service.syncChatThread(threadId, {
        kind,
        ...(kind === "idle" ? { text: event.lastAssistantText ?? null } : {}),
        ...(kind === "failed" ? { error: event.error ?? null } : {}),
        at,
      }))
      .then(() => nativeReviews.afterThreadSync(threadId))
      .catch((error: unknown) => bb.log.warn(`chat event ${kind} ${threadId}: ${error instanceof Error ? error.message : String(error)}`));
  };
  // A chat someone opens in a worker's workspace joins the task.
  bb.events.on("thread.created", (payload: unknown) => {
    const thread = (
      payload as {
        thread?: { id?: string; environmentId?: string | null; providerId?: string | null; parentThreadId?: string | null; originPluginId?: string | null };
      }
    ).thread;
    // Chats the plugin opens itself are recorded when it opens them.
    if (typeof thread?.id !== "string" || thread.originPluginId === bb.pluginId) return;
    void service
      .adoptWorkspaceChat({
        id: thread.id,
        environmentId: thread.environmentId ?? null,
        providerId: thread.providerId ?? null,
        parentThreadId: thread.parentThreadId ?? null,
      })
      .then((adopted) => (adopted ? changed() : undefined))
      .catch((error: unknown) => bb.log.warn(`adopt ${thread.id}: ${error instanceof Error ? error.message : String(error)}`));
  });
  bb.events.on("thread.idle", onThread("idle"));
  bb.events.on("thread.idle", (payload: unknown) => {
    const id = (payload as { thread?: { id?: string } }).thread?.id;
    if (typeof id === "string") runtime.turnOrigins?.clear(id);
  });
  // Notices held back while a chat was busy go out once its turn ends.
  bb.events.on("thread.idle", () => {
    void service.deliverPending().catch(() => undefined);
  });
  // The relay keeps a requested handoff note.
  bb.events.on("thread.idle", (payload: unknown) => {
    const event = payload as { thread?: { id?: string; updatedAt?: unknown }; lastAssistantText?: string | null };
    if (typeof event.thread?.id !== "string") return;
    const at = typeof event.thread.updatedAt === "number" ? event.thread.updatedAt : null;
    void runtime.relayIdle(event.thread.id, event.lastAssistantText ?? null, at).catch(() => undefined);
  });
  // Usage limits, from any chat on this bb (a limit is account-wide).
  bb.events.on("turn.failed", (payload: unknown) => {
    const event = payload as TurnFailure & { threadId?: string };
    const until = limitFromTurnFailure(event);
    if (until === null || typeof event.threadId !== "string") return;
    void (async () => {
      let provider = PROVIDER_OF_ID[event.rateLimits?.providerId ?? ""];
      if (provider === undefined) {
        const thread = (await bb.sdk.threads.get({ threadId: event.threadId! }).catch(() => null)) as { providerId?: string | null } | null;
        provider = PROVIDER_OF_ID[thread?.providerId ?? ""];
      }
      if (provider !== undefined) await limits.record(provider, until, limitWindowFromTurnFailure(event));
    })().catch(() => undefined);
  });
  // A Claude chat stopped at a limit: remember it, and continue it at once if paid Claude is available already.
  bb.events.on("turn.failed", (payload: unknown) => {
    const event = payload as TurnFailedPayload;
    if (!mayBeLimitStop(event) || typeof event.threadId !== "string") return;
    const threadId = event.threadId;
    // A burst of stops makes one check a few seconds later, not one pass each.
    void paidResume
      .stopped(threadId, typeof event.requestId === "string" ? event.requestId : null)
      .then((recorded) => (recorded ? paidTimer.soon() : undefined))
      .catch((error: unknown) => bb.log.warn(`paid resume ${threadId}: ${error instanceof Error ? error.message : String(error)}`));
  });
  bb.events.on("thread.failed", (payload: unknown) => {
    const event = payload as { thread?: { providerId?: string | null }; error?: string | null };
    const provider = PROVIDER_OF_ID[event.thread?.providerId ?? ""];
    const until = limitFromErrorText(event.error);
    if (provider !== undefined && until !== null) void limits.record(provider, until, limitWindowFromErrorText(event.error)).catch(() => undefined);
  });
  bb.events.on("thread.failed", onThread("failed"));
  bb.events.on("thread.active", onThread("active"));
  bb.events.on("thread.archived", onThread("archived"));

  // Any other chat on this bb: one recovery message after a steer-triggered provider Bad Request.
  const chatRecovery = createChatRecovery({
    enabled: async () => (await settings.get()).recoverChatsAfterSteer === true,
    // Boat task chats have their own retry (with the orchestrator's notices).
    isTaskThread: (threadId) => service.store.byThread(threadId) !== null,
    threads: {
      state: (threadId) => chatRunner.state(threadId),
      turnEvents: (threadId) => chatRunner.turnEvents(threadId),
      goalEvents: async (threadId) => {
        const raw = (await bb.sdk.threads.events.list({ threadId, order: "desc", limit: "20", types: [...GOAL_EVENT_TYPES] } as never)) as unknown;
        return (Array.isArray(raw) ? raw : ((raw as { events?: unknown[] } | null)?.events ?? [])) as TurnEventRow[];
      },
      // A new turn now, or bb's queue (which the recovery withdraws from at once); never a steer.
      send: (threadId, text) => chatRunner.send(threadId, text, { steer: false }),
      withdraw: (threadId, queuedMessageId) => chatRunner.withdraw(threadId, queuedMessageId),
    },
    store: new ChatRecoveryStore(() => bb.storage.database()),
    guards: service.store,
    log: { info: (line) => bb.log.info(line), warn: (line) => bb.log.warn(line) },
    signal: lifecycle.signal,
  });
  const recoverChat = (threadId: unknown) => {
    if (typeof threadId === "string") void chatRecovery.failed(threadId).catch((error: unknown) => bb.log.warn(`chat recovery ${threadId}: ${error instanceof Error ? error.message : String(error)}`));
  };
  bb.events.on("thread.failed", (payload: unknown) => recoverChat((payload as { thread?: { id?: unknown } }).thread?.id));
  bb.events.on("turn.failed", (payload: unknown) => recoverChat((payload as { threadId?: unknown }).threadId));
  bb.events.on("thread.idle", (payload: unknown) => {
    const threadId = (payload as { thread?: { id?: unknown } }).thread?.id;
    if (typeof threadId === "string") void chatRecovery.idle(threadId).catch(() => undefined);
  });

  // boat's auto-stop doesn't see a bb chat working: keep its sandbox on while a turn runs.
  const keepSandboxesOn = createSandboxKeeper(bb, {
    boat,
    store: service.store,
    settings: readSettings,
    signal: lifecycle.signal,
    log: (line) => bb.log.warn(line),
    info: (line) => bb.log.info(line),
    changed: () => changed(),
    // A task moving to a chat there: the move keeps its sandbox up.
    skip: (sandboxId) => service.isMovingSandbox(sandboxId),
    // A dispatch, ship or wake in flight there: never suspended under it.
    held: (sandboxId) => service.holdsSandbox(sandboxId),
    // A headless task's finished agent left processes computing there (boat ps).
    computing: (sandboxId) => service.processesBusy(sandboxId),
    // The watchdog tells the keeper's planned stops from ones that cut work off.
    suspended: (hostId, underWork) => watchdogRef?.planned(hostId, underWork),
    stopsComputing: (sandboxId, deadline) => void watchdogRef?.headlessStopped({ sandboxId, stoppedAt: deadline, how: "auto-stop" }).catch(() => undefined),
  });

  // The watchdog: bb's record of Boat sandbox machines true to boat, chats
  // waiting on a stopped machine resumed, and a [boat] notice per incident.
  const watchdog = createWatchdog(bb, {
    boat: sandboxProviders.default,
    store: service.store,
    kv: bb.storage.kv,
    // Its resumes take slots from the same wake pacer (it waits out the hold, never sets it).
    wakes: wakePacer,
    // The same boat ps readings the idle stop and the keeper go by.
    computing: (sandboxId) => service.processesBusy(sandboxId),
    tell: (threadId, text) => runtime.tellOrchestrator(threadId, text),
    // An orchestrator being handed over hears of it once its successor is in place.
    deferred: (threadId) => runtime.isHandingOver(threadId),
    // Relay progress and reset waits stay in-chat; only task needs-you/ready pushes are sent.
    notifyUser: async () => undefined,
    // A move, resize, dispatch, ship or wake there: the plugin is at it itself.
    held: (sandboxId) => service.holdsSandbox(sandboxId),
    suspended: (hostId) => service.noteSuspended(hostId),
    resumed: (hostId) => service.noteResumed(hostId),
    changed: () => changed(),
    log: (line) => bb.log.warn(line),
    info: (line) => bb.log.info(line),
    signal: lifecycle.signal,
  });
  watchdogRef = watchdog;
  // A message queued for a chat whose worker missed background work in a stop: the note goes in front.
  // One queued for a machine that's offline: check at once instead of on the next pass.
  bb.events.on("message.queued", (payload: unknown) => {
    const entry = (payload as { entry?: QueuedRow }).entry;
    if (entry === undefined || typeof entry.threadId !== "string") return;
    if (entry.waitingOn?.kind === "host-offline") wakeMonitor();
    void watchdog.queued(entry).catch(() => undefined);
  });
  // A message that carried the note: deleted before it ran, the note waits for the next one.
  bb.events.on("message.cancelled", (payload: unknown) => {
    const entry = (payload as { entry?: QueuedRow }).entry;
    if (entry !== undefined && typeof entry.id === "string") void watchdog.cancelled(entry).catch(() => undefined);
  });
  bb.events.on("message.dispatched", (payload: unknown) => {
    const entry = (payload as { entry?: QueuedRow }).entry;
    if (entry !== undefined && typeof entry.id === "string") watchdog.dispatched(entry);
  });
  // The same note for a message that would go straight to the worker: held a moment, once, to add it.
  // The plugin's own wake-up for a held group, in case bb doesn't honor the wait's sendAt: at the guard's
  // expiry, have bb re-attempt held rows, and the hook lets the group through. One timer per guard.
  const deadlines = new Map<string, ReturnType<typeof setTimeout>>();
  const clearDeadline = (queuedMessageId: string) => {
    const timer = deadlines.get(queuedMessageId);
    if (timer === undefined) return;
    clearTimeout(timer);
    deadlines.delete(queuedMessageId);
  };
  const armDeadline = (queuedMessageId: string, createdAt: number) => {
    if (deadlines.has(queuedMessageId) || lifecycle.signal.aborted) return;
    const timer = setTimeout(() => {
      deadlines.delete(queuedMessageId);
      if (lifecycle.signal.aborted) return;
      void bb.experimental_hooks.recheck("message.dispatch").catch((error: unknown) => bb.log.warn(`queue guard ${queuedMessageId}: recheck at expiry failed: ${error instanceof Error ? error.message : String(error)}`));
    }, Math.max(0, createdAt + GROUP_HOLD_MS - Date.now()) + 50);
    (timer as { unref?: () => void }).unref?.();
    deadlines.set(queuedMessageId, timer);
  };
  lifecycle.signal.addEventListener("abort", () => {
    for (const timer of deadlines.values()) clearTimeout(timer);
    deadlines.clear();
  }, { once: true });

  // A withdrawn row bb grouped with newer input: remove it, then have bb dispatch the rest again.
  const releasing = new Set<string>();
  const releaseGroup = async (threadId: string, queuedMessageId: string) => {
    if (releasing.has(queuedMessageId)) return;
    releasing.add(queuedMessageId);
    try {
      for (let round = 0; round < RELEASE_ROUNDS && !lifecycle.signal.aborted; round++) {
        // Let bb queue the group on the plugin's wait first.
        await sleep(round === 0 ? 250 : RELEASE_RETRY_MS, lifecycle.signal);
        if ((await chatRunner.withdraw(threadId, queuedMessageId).catch(() => "stuck" as const)) !== "removed") continue;
        service.store.settleQueuedGuard(queuedMessageId, "removed");
        clearDeadline(queuedMessageId);
        bb.log.info(`removed withdrawn queued message ${queuedMessageId} from ${threadId}; bb dispatches the messages grouped with it again`);
        // bb re-attempts every row queued on a plugin wait, through this hook again (SDK: experimental_hooks.recheck).
        await bb.experimental_hooks.recheck("message.dispatch");
        return;
      }
      if (!lifecycle.signal.aborted) {
        bb.log.warn(`couldn't remove withdrawn queued message ${queuedMessageId} from ${threadId}; the messages grouped with it stay queued, waiting on Harbormaster, until it's deleted`);
      }
    } finally {
      releasing.delete(queuedMessageId);
    }
  };
  bb.experimental_hooks.on("message.dispatch", async (context) => {
    // Who started this turn (boat_delivery_policy acts only on the owner's own words).
    runtime.turnOrigins?.record(context);
    const teamDecision=runtime.team?.dispatch(context);
    if(teamDecision && teamDecision.action!=="proceed")return teamDecision;
    // A steer retry or chat recovery the plugin withdrew but bb's queue may still hold: never let it run.
    const queuedIds = context.queuedMessages.map((row) => row.id);
    const guard = service.store.queuedGuard(queuedIds);
    const guarded = guard?.queuedMessageId ?? null;
    if (guarded !== null && queuedIds.length <= 1) {
      bb.log.warn(`refused queued message ${guarded} in ${context.thread.id}: the plugin withdrew it, the chat moved on before it could run`);
      return { action: "reject", message: "Harbormaster withdrew this automatic message: the chat moved on before it could run." };
    }
    if (guard !== null && Date.now() - guard.createdAt < GROUP_HOLD_MS) {
      // Grouped with newer input: refusing would refuse that too, and a hook can't take one row out of a group.
      // Hold the group (nothing is refused or lost), delete only the withdrawn row, then bb dispatches the rest again.
      // sendAt is bb's own wake-up for this wait: it comes even if the cleanup gives up or the plugin reloads.
      // The plugin's timer is the second one, should bb not honor sendAt.
      bb.log.warn(`held a queued group in ${context.thread.id}: it carries withdrawn message ${guarded}, which the plugin removes before the rest goes out`);
      armDeadline(guard.queuedMessageId, guard.createdAt);
      void releaseGroup(context.thread.id, guard.queuedMessageId);
      return { action: "wait", reason: "Harbormaster is removing an automatic message it withdrew; your messages go out right after.", sendAt: guard.createdAt + GROUP_HOLD_MS };
    }
    if (guard !== null) {
      // Fail open: real input is never held longer. The accepted exception: the withdrawn row goes out with it,
      // so that stale retry or recovery runs once next to the newer input. Its guard and timer go.
      bb.log.warn(`let a queued group in ${context.thread.id} through with withdrawn message ${guarded}: it couldn't be removed within ${GROUP_HOLD_MS / 60_000} minutes`);
      service.store.dropQueuedGuard(guard.queuedMessageId);
      clearDeadline(guard.queuedMessageId);
    }
    // A retry at a usage limit's reset that would wake a Boat sandbox: one every 30 s.
    const paced = await resets.dispatch(context).catch(() => null);
    if (paced !== null) return paced;
    const start = await nativeStart(context, runtime, quotas);
    if (start?.action === "wait" || start?.action === "reject") return start;
    return watchdog.dispatch({
      threadId: context.thread.id,
      attempt: context.attempt,
      text: context.input.text,
      queued: context.queuedMessages as unknown as QueuedRow[],
      originPluginId: typeof context.originPluginId === "string" ? context.originPluginId : null,
    });
  });

  // On start: drop guards whose queue row is gone, then have bb re-attempt rows held on plugin waits
  // (a group held before a reload): expired guards let theirs through at once, young ones are cleaned up
  // as before, and each still-young guard gets its expiry timer back.
  void (async () => {
    for (const guard of service.store.queuedGuards()) {
      const listed = (await bb.sdk.threads.queuedMessages.list({ threadId: guard.threadId }).catch(() => null)) as unknown;
      if (Array.isArray(listed) && !listed.some((row) => (row as { id?: unknown } | null)?.id === guard.queuedMessageId)) {
        service.store.dropQueuedGuard(guard.queuedMessageId);
        continue;
      }
      if (guard.createdAt + GROUP_HOLD_MS > Date.now()) armDeadline(guard.queuedMessageId, guard.createdAt);
    }
    await bb.experimental_hooks.recheck("message.dispatch");
  })().catch((error: unknown) => bb.log.warn(`queue guards on start: ${error instanceof Error ? error.message : String(error)}`));

  // Monitor: check running tasks, collect results, notify, stop idle sandboxes.
  const recoverProviders=createProviderRecovery({providers:()=>sandboxProviders.enabled,keyPresent:id=>id!=="scaleway" || providerSecrets.scalewayKeyPresent(),signal:lifecycle.signal,warn:message=>bb.log.warn(message)});
  bb.background.service("monitor", {
    async start(signal) {
      // bb stops services (with a short grace) before dispose hooks run, so
      // abort in-flight boat calls as soon as the service is stopped.
      const abortMonitor = () => { lifecycle.abort(); runtime.startQueue.dispose(); };
      signal.addEventListener("abort", abortMonitor, { once: true });
      if (signal.aborted) { abortMonitor(); return; }
      await watchdog.load().catch((error: unknown) => bb.log.warn(`watchdog notes: ${error instanceof Error ? error.message : String(error)}`));
      if (signal.aborted) return;
      paidTimer.start();
      let lastRelayAt = 0;
      while (!signal.aborted) {
        try {
          // Also delivers notices a restart or a failed send left pending.
          if (service.hasOpenWork()) await service.sweep();
          else await service.deliverPending();
          // Project sources the plugin added that nothing needs (after a start, then every ten minutes), even with no open task.
          await service.sweepProjectSourcesIfDue();
          await nativeReviews.tick();
          await runtime.startQueue.tick();
          await runtime.team?.settle();
          await attentionNotifications?.flush();
        } catch (error) {
          bb.log.warn(`monitor sweep failed: ${error instanceof Error ? error.message : String(error)}`);
        }
        // The relay: orchestrators move between Claude and Codex around usage limits.
        if (Date.now() - lastRelayAt >= RELAY_INTERVAL_MS) {
          lastRelayAt = Date.now();
          try {
            const actions = await runtime.relayTick();
            for (const action of actions) if (action.kind !== "skipped") bb.log.info(`relay ${action.threadId}: ${action.kind} (${action.reason})`);
            // Fresh usage numbers for open overviews.
            bb.rpc.experimental_invalidate([TAGS.relay]);
          } catch (error) {
            bb.log.warn(`relay failed: ${error instanceof Error ? error.message : String(error)}`);
          }
        }
        try {
          await keepSandboxesOn();
        } catch (error) {
          bb.log.warn(`machine keeper failed: ${error instanceof Error ? error.message : String(error)}`);
        }
        // Persist one forecast per week even when no usage page is open.
        try {
          const before = store.monthlyMacs.active().map(item=>item.id).join(",");
          const after = store.monthlyMacs.refresh(monthlyMacPrices((await settings.get()).monthlyMacPricesJson)).map(item=>item.id).join(",");
          if (before !== after) changed();
        }
        catch (error) { bb.log.warn(`monthly Mac forecast failed: ${String(error)}`); }
        await service.maintainOwnMac().catch(error=>bb.log.warn(`Your Mac check failed: ${String(error)}`));
        await recoverProviders();
        await maintainLeasesAndKeepAwake({
          hasMacLeases: () => store.macLeases.held().length > 0,
          mac: () => service.processMacLeases(),
          keepAwake: () => sandboxProviders.get(INSTABOX_PROVIDER_ID) !== null ? keepInstaboxAwake?.() ?? Promise.resolve() : Promise.resolve(),
          warn: (line) => bb.log.warn(line),
        });
        // Expiry can clear a reminder after the last lease has ended; refresh
        // open page/provider reads even when there is no compute to maintain.
        service.refreshCredentialNotices();
        try {
          await watchdog.tick();
        } catch (error) {
          bb.log.warn(`watchdog failed: ${error instanceof Error ? error.message : String(error)}`);
        }
        // Boat's own later wake of a sandbox boat.dev couldn't restore (one a pass, paced).
        try {
          await wakes.tick();
        } catch (error) {
          bb.log.warn(`wake retries failed: ${error instanceof Error ? error.message : String(error)}`);
        }
        // A sandbox a cut-off `bb boat sandbox wake` left stopped: started again (paced).
        try {
          await sandboxWaker?.recover();
        } catch (error) {
          bb.log.warn(`sandbox wake recovery failed: ${error instanceof Error ? error.message : String(error)}`);
        }
        // Running turns are checked often; waiting tasks (idle-stop, notices) slowly.
        const intervalMs = service.hasActiveWork() ? POLL_INTERVAL_MS : 60_000;
        const wake = new AbortController();
        wakeMonitor = () => {
          wakeMonitor = () => undefined;
          // Give boat a moment to register the new turn.
          setTimeout(() => wake.abort(), 5_000);
        };
        await sleep(intervalMs, AbortSignal.any([signal, wake.signal]));
        wakeMonitor = () => undefined;
      }
    },
  });
}
