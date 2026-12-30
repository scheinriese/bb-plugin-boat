import { readTeamThread } from "./thread.ts";
import { PERSONAL_PROJECT_ID } from "../orchestrator.ts";
import { createTeamMirror } from "./mirror.ts";
import type { MessageDispatchHookContext } from "@get-bb/plugin-sdk";
import { parseTeamResult } from "./result.ts";
import { z } from "zod";
import type { Runtime } from "../runtime.ts";
import {
  teamRpcContract,
  assignmentInputSchema,
  askToolInputSchema,
  isMergeAsk,
  isShipScopeAsk,
  resultSchema,
  answerTakesEffect,
  type Ask,
  type GestureAction,
} from "../../contract-team.ts";
import { TeamEngine } from "./engine.ts";
import { setupRefresher, yourMoveReader } from "./your-move-sources.ts";
import {
  core,
  memberInstructions,
  projectLeadInstructions,
  TEAM_TOOL_RULES,
} from "./instructions.ts";
import { parseOrchestratorProject } from "../projects.ts";
import { refusePlugins, registerOwnerRpc } from "../owner-consent.ts";
import { perItem, readShipWork, SHIP_ACTION } from "./consent.ts";
import { retireStaleAsks } from "./stale-asks.ts";
import { createRelevance } from "./relevance.ts";
import { cleanupTarget, createCleanup, type CleanupOptions } from "./cleanup.ts";
import { createGestures } from "./gestures.ts";
import type { PullRequestState } from "../github.ts";
import { shipLabels, type ShipTarget } from "./ask-labels.ts";
import { finishedAsks, taskWorkFacts } from "./finished-asks.ts";
import { staleRecommendations } from "./review-recommendation.ts";
import { sameHeads } from "../review-heads.ts";
import { approvalsCovering, approvalsHold, NEW_OWNER_WORDS, OWNER_APPROVE_TOOL, ownerApprove } from "./chief-consent.ts";
import { checkProposalViews } from "../check-proposals.ts";
import { ownerWroteIn } from "../turn-origins.ts";
import { TaskError } from "../service.ts";
/** Bound the cause chain without losing the HTTP/SDK error that explains setup failure. */
export function describeTeamSetupError(error: unknown): string {
  const messages: string[] = [],
    seen = new Set<unknown>();
  while (error != null && !seen.has(error) && messages.length < 4) {
    seen.add(error);
    const item = error as {
      message?: unknown;
      code?: unknown;
      status?: unknown;
      cause?: unknown;
    };
    const message =
      typeof item.message === "string" ? item.message : String(error);
    const code = typeof item.code === "string" ? ` [code=${item.code}]` : "";
    const status =
      typeof item.status === "number" ? ` [status=${item.status}]` : "";
    messages.push(message.slice(0, 500) + code + status);
    error = item.cause;
  }
  return messages.join(" <- caused by: ");
}
/** Workbench's bb plugin id (its package is bb-plugin-workbench-sidebar). */
export const WORKBENCH_PLUGIN_ID = "workbench-sidebar";
export function isWorkbenchProvider(value: unknown): boolean {
  if (typeof value !== "string") return false;
  // bb stores the selection as pluginId/registrationId. Accept the earlier
  // colon representation, the bare plugin id and the short id used before.
  const plugin = value.split(/[/:]/)[0];
  return plugin === WORKBENCH_PLUGIN_ID || plugin === "workbench";
}
/** bb's default selection: the first thread list plugin installed, else its own. */
const isAutomaticThreadList = (value: unknown) =>
  value === undefined || value === null || value === "" || value === "__automatic__";
/**
 * Who draws the sidebar's thread list, and whether that came from reads that
 * all succeeded. An explicit choice decides; with bb's automatic default, an
 * installed and enabled Workbench is the list. When a read fails, `workbench`
 * is the best guess for a cold start and `observed` is false.
 */
async function observeWorkbench(
  bb: Runtime["bb"],
): Promise<{ workbench: boolean; observed: boolean }> {
  const preferences = await Promise.resolve()
    .then(() => bb.sdk.system.uiPreferences.list())
    .catch(() => null);
  const value = preferences?.preferences["sidebar.threadListProvider"]?.value;
  if (isWorkbenchProvider(value)) return { workbench: true, observed: true };
  if (!isAutomaticThreadList(value))
    return { workbench: false, observed: true };
  const installed = await Promise.resolve()
    .then(() => bb.sdk.plugins.list())
    .catch(() => null);
  return {
    workbench: !!installed?.plugins.some(
      (plugin) =>
        plugin.id === WORKBENCH_PLUGIN_ID &&
        plugin.enabled &&
        plugin.app.hasApp,
    ),
    observed: !!preferences && !!installed,
  };
}
/**
 * Whether Workbench draws the sidebar's thread list, so the chief's tile owns
 * the needs-you count and the native nav entry shows none. A failed read
 * keeps the last owner observed by a successful one, so a transient error
 * never brings the native count back beside Workbench's. Only a cold start
 * with no successful read keeps the native count. `onObserved` gets the owner
 * whenever every read succeeded, so the caller can pass it back next time.
 */
export async function detectWorkbench(
  bb: Runtime["bb"],
  lastObserved: boolean | null = null,
  onObserved?: (workbench: boolean) => void,
): Promise<boolean> {
  const { workbench, observed } = await observeWorkbench(bb);
  if (observed) onObserved?.(workbench);
  return observed || lastObserved === null ? workbench : lastObserved;
}
export const TEAM_TOOLS = [
  "team_directory",
  "team_board",
  "team_assign",
  "team_start",
  "team_progress",
  "team_wait",
  "team_report",
  "team_create_ask",
  "team_recommend",
  "team_answer_card",
  "team_standing_read",
  "team_grant_use",
  "team_effect_report",
  OWNER_APPROVE_TOOL,
];
export function createTeamRuntime(
  runtime: Runtime,
  options: {
    /** Where pull requests stand on GitHub (src/github.ts pullRequestStates); tests pass their own. */
    pullRequestStates?: (urls: string[], signal?: AbortSignal) => Promise<Map<string, PullRequestState>>;
    /** Clear all's Undo window and archive step (src/team/cleanup.ts); tests pass their own. */
    cleanup?: Omit<CleanupOptions, "log">;
  } = {},
) {
  const { bb, service } = runtime;
  const engine = new TeamEngine(service.store.team, () => {
    bb.rpc.experimental_invalidate(["boat:team"]);
    runtime.changed();
  });
  // The relevance re-check: what no longer needs the owner retires (src/team/relevance.ts).
  const relevance = createRelevance(runtime, engine, {
    lookup: options.pullRequestStates,
    changed: () => engine.changed(),
    log: (text) => bb.log.warn(text),
  });
  // Clear all in the tray's Cleanup group: owner-only, archives before it lets go (src/team/cleanup.ts).
  const cleanup = createCleanup(service, engine, { ...options.cleanup, log: (text) => bb.log.info(text) });
  // The owner's taps that carry consent, proven by their composer's message (src/team/gestures.ts).
  const gestures = createGestures({ pluginId: bb.pluginId, log: (text) => bb.log.info(text) });
  const CONFIRM_CHANGED = "This confirmation timed out or changed. Review it again";
  const plainTitle = (text: string) => text.replace(/\s+/g, " ").trim().slice(0, 120);
  /**
   * What a tap's message says in the chief's home: plain words, labelled as
   * Team's (so no chat check reads them as the owner's own OK to ship or to
   * throw work away), naming exactly what was tapped.
   */
  function gestureText(action: GestureAction): string {
    if (action.kind === "clearAll") {
      const count = new Set(action.items.filter((item) => typeof cleanupTarget(engine, service, item.askId, item.revision) !== "string").map((item) => item.askId)).size;
      if (count === 0) throw new Error("Nothing in Cleanup can be let go now");
      return `[team · tap] Clear all: let go of ${count} old item${count === 1 ? "" : "s"} in Cleanup. Harbormaster archives each one's work first. [/team]`;
    }
    const ask = engine.store.get("ask", action.askId);
    if (action.kind === "confirmAsk" && (isMergeAsk(ask) || ask.revision !== action.revision || ask.state !== "confirming")) throw new Error(CONFIRM_CHANGED);
    if (action.kind === "answerAsk") {
      const stale = engine.stale(ask, action.revision);
      if (stale) throw new Error(stale);
      if (!answerTakesEffect(ask, action.option)) throw new Error("This answer takes effect only after its confirm: tap it as usual");
    }
    const optionId = action.kind === "answerAsk" ? action.option : (ask.answer?.option ?? "");
    const option = ask.options.find((o) => o.id === optionId);
    if (!option) throw new Error("This ask changed; check it again");
    return `[team · tap] ${action.kind === "confirmAsk" ? "Confirm" : "Answer"} “${plainTitle(option.label)}” on “${plainTitle(ask.title)}”. [/team]`;
  }
  const turnOrigins = new Map<
    string,
    { initiator: string; senderThreadId: string | null; input: string }
  >();
  // The plugin (re)started: while it was down, no dispatch hook of its saw the
  // owner's messages, so fresh words may have come unseen. Every unused
  // approval said in the chief's chat goes (docs/team/SPEC.md §5.13). Earlier
  // words can't approve anything new: their turn's record is gone with the process.
  try {
    engine.store.retireApprovals("the plugin restarted, so the owner's messages since weren't seen", engine.at());
  } catch (error) {
    bb.log.warn(`Team couldn't retire approvals at start: ${error instanceof Error ? error.message : String(error)}`);
  }
  let holdsCleared = false;
  let workbench = false,
    // The owner from the last read that fully succeeded; null until one does.
    observedWorkbench: boolean | null = null,
    flushing: Promise<void> | null = null,
    preparing: Promise<void> | null = null;
  const mirror = createTeamMirror(runtime, engine);
  // One cached reading for Today, the chief's tile and the nav badge; Today's
  // reads keep its sign-in rows fresh.
  const readYourMove = yourMoveReader(runtime, engine);
  const refreshSetup = setupRefresher(runtime, () => runtime.changed());
  let saving: Promise<unknown> = Promise.resolve();
  function saveSerially<T>(run: () => Promise<T>): Promise<T> {
    const next = saving.then(run, run);
    saving = next.catch(() => undefined);
    return next;
  }
  async function prepare(enabling = false) {
    if (!engine.enabled() && !enabling) return;
    // A failed bootstrap requires an explicit retry, including after plugin reload.
    if (!enabling && engine.store.setting("homeSetupFailed", false)) {
      engine.store.saveSetting("enabled", false);
      engine.changed();
      return;
    }
    if (preparing) return preparing;
    preparing = (async () => {
      workbench = await detectWorkbench(bb, observedWorkbench, (owner) => {
        observedWorkbench = owner;
      });
      const members = engine.store.list("member");
      let chief =
        members.find((m) => m.kind === "lead") ?? engine.enable("Nora", false);
      if (chief.projectId === "personal")
        chief = engine.saveMember(chief, { projectId: PERSONAL_PROJECT_ID });
      if (!chief.homeThreadId) {
        const spawned = await bb.sdk.threads.spawn({
          projectId: PERSONAL_PROJECT_ID,
          title: chief.name,
          origin: "plugin",
          originPluginId: bb.pluginId,
          input: [
            {
              type: "text",
              text: "[team · setup] Plugin bootstrap, not a user request. Introduce yourself as the chief of staff in two or three sentences and explain how to hand you work. Do not start any work yet. [/team]",
              mentions: [],
            },
          ],
          environment: { type: "host", workspace: { type: "personal" } },
          pinned: !workbench,
        });
        const record = spawned as unknown as {
          id?: string;
          threadId?: string;
          thread?: { id: string };
        };
        const threadId = record.thread?.id ?? record.threadId ?? record.id;
        if (!threadId) throw new Error("bb did not return the home chat");
        chief = engine.home(chief, threadId, PERSONAL_PROJECT_ID);
      } else {
        try {
          const thread = await readTeamThread(bb, chief.homeThreadId);
          const availability = thread.available ? "available" : "unavailable";
          if (!thread.available)
            mirror.problem(
              "chief home",
              chief.id,
              new Error("The home chat is archived or deleted"),
            );
          if (
            chief.availability !== availability ||
            (thread.projectId && chief.projectId !== thread.projectId)
          )
            chief = engine.saveMember(chief, {
              projectId: thread.projectId ?? chief.projectId,
              availability,
            });
        } catch (error) {
          if (chief.availability !== "unknown")
            chief = engine.saveMember(chief, { availability: "unknown" });
          mirror.problem("chief home", chief.id, error);
        }
      }
      const at = members.findIndex((m) => m.id === chief.id);
      if (at < 0) members.push(chief);
      else members[at] = chief;
      engine.store.saveSetting("homeSetupFailed", false);
      if (enabling) engine.store.saveSetting("enabled", true);
      engine.ensureEnabledAt(chief);
      await mirror.sync(chief, members);
      // After the lead sync: an approval no answer could make usable (an
      // older repo-wide ship ask, an expired scope, a scope whose members are
      // all paused or gone) closes with its reason instead of waiting on you.
      const waiting = engine.store.waitingScopedAsks();
      const retired = new Set<string>();
      try {
        for (const ask of retireStaleAsks(runtime, engine, waiting)) retired.add(ask.id);
      } catch (error) {
        mirror.problem("ask", "retire", error);
      }
      // Then what no longer needs the owner at all: its pull request merged
      // or closed, its task shipped or closed, its sandbox deleted, a newer
      // ask about the same work. Harbormaster's records only; GitHub's
      // answers come from the render's refresh below.
      try {
        for (const ask of relevance.pass()) retired.add(ask.id);
      } catch (error) {
        mirror.problem("ask", "relevance", error);
      }
      // Open ship asks raised before the plugin wrote their labels ("Ship",
      // confirmed with "Apply this action") say the outcome instead, once.
      for (const ask of waiting)
        if (!retired.has(ask.id) && ask.state === "open")
          try {
            const labels = shipLabels(ask, shipTargets(ask.scope?.targets ?? []));
            if (labels) engine.putAsk(ask, labels);
          } catch (error) {
            mirror.problem("ask label", ask.id, error);
          }
      try {
        engine.attachAskThreads();
      } catch (error) {
        mirror.problem("ask chat", "backfill", error);
      }
      try {
        engine.relabelOlderTaps();
      } catch (error) {
        mirror.problem("ask answer", "relabel", error);
      }
      // A ship's or merge's hold waits in this process; one left from before a
      // reload has nobody waiting, so its countdown and Cancel go.
      if (!holdsCleared) {
        holdsCleared = true;
        try {
          engine.endOrphanedHolds();
        } catch (error) {
          mirror.problem("ask answer", "holds", error);
        }
      }
    })()
      .catch((error) => {
        if (!engine.chief()?.homeThreadId) {
          engine.store.saveSetting("enabled", false);
          engine.store.saveSetting("homeSetupFailed", true);
        }
        bb.log.warn(`Couldn't enable Team: ${describeTeamSetupError(error)}`);
        engine.changed();
        throw new Error(
          "Couldn't enable Team: the home chat could not be prepared. Please try again.",
          { cause: error },
        );
      })
      .finally(() => {
        preparing = null;
      });
    return preparing;
  }
  function recipientMember(threadId: string) {
    return (
      engine.store.list("member").find((m) => m.homeThreadId === threadId) ??
      engine.memberForThread(threadId)
    );
  }
  async function flush() {
    if (!engine.enabled()) return;
    if (flushing) return flushing;
    flushing = (async () => {
      // Reconcile recipients before taking a send claim, including after reload.
      await prepare();
      for (const receipt of engine.store
        .list("receipt")
        .filter((r) => r.state === "pending")) {
        if (!engine.enabled()) break;
        try {
          const thread = await readTeamThread(bb, receipt.threadId);
          if (!thread.available) continue;
        } catch (error) {
          mirror.problem("delivery recipient", receipt.threadId, error);
          continue;
        }
        // Native lookup yielded: re-read user intent and the outbox before claiming.
        const fresh = engine.store.get("receipt", receipt.id);
        if (
          !engine.enabled() ||
          fresh.state !== "pending" ||
          fresh.threadId !== receipt.threadId
        )
          continue;
        const member = recipientMember(receipt.threadId);
        if (
          member &&
          (member.status !== "active" ||
            member.pauseRequested ||
            member.availability !== "available")
        )
          continue;
        const a = receipt.assignmentId
          ? engine.store.get("assignment", receipt.assignmentId)
          : null;
        if (receipt.kind === "assignment" && a?.status === "closed") continue;
        engine.store.put(
          "receipt",
          { ...receipt, state: "sending", updatedAt: engine.at() },
          0,
        );
        try {
          const sent = await bb.sdk.threads.send({
            threadId: receipt.threadId,
            mode: "queue-if-active",
            input: [{ type: "text", text: receipt.text, mentions: [] }],
          });
          engine.store.put(
            "receipt",
            {
              ...receipt,
              state: "accepted",
              delivery: JSON.stringify(sent),
              updatedAt: engine.at(),
            },
            0,
          );
          if (sent.delivery === "sent")
            engine.store.saveSetting(
              `seen:${receipt.threadId}:${receipt.nonce}`,
              true,
            );
          const current = a ? engine.store.get("assignment", a.id) : null;
          if (receipt.kind === "assignment" && current?.status === "queued")
            engine.updateAssignment(
              current,
              {
                status: current.mode === "notify" ? "closed" : "delivered",
                outcome: current.mode === "notify" ? "done" : null,
              },
              "delivered",
              "team",
            );
        } catch {
          // Never automatically resend an ambiguous send: preserve the receipt
          // and raise a visible problem, since this host has no idempotent send.
          engine.store.put(
            "receipt",
            { ...receipt, state: "uncertain", updatedAt: engine.at() },
            0,
          );
          engine.incident(
            "A team message needs delivery checked",
            a?.id ?? null,
          );
        }
      }
      engine.changed();
    })().finally(() => {
      flushing = null;
    });
    return flushing;
  }
  async function settle() {
    await prepare();
    engine.sweep();
    await flush();
  }
  // The tray's UI handlers: the only place the owner's consent is made for an
  // ask (src/owner-consent.ts). The agent tools below never get `owner`.
  registerOwnerRpc(bb, teamRpcContract, {
    teamState: async () => {
      await prepare();
      const state = engine.state(
        workbench,
        engine.enabled() ? readYourMove() : undefined,
        // From the tasks themselves, also those from before Team (no board entry).
        finishedAsks(engine.store.list("ask"), (id) => taskWorkFacts(service.store, id)),
        staleRecommendations(engine.store.list("ask"), (id) => service.store.get(id)),
        // Projects' proposed checks, with their exact commands, for the tray's and Your move's taps.
        engine.enabled() ? checkProposalViews(runtime) : [],
        engine.enabled() ? relevance.recentRows() : [],
        cleanup.view(),
      );
      if (engine.enabled()) {
        // Then check the sign-ins again, in the background (at most once a minute).
        void refreshSetup();
        // And ask GitHub where the pull requests the cards name stand (each at most every 2 minutes, batched).
        void relevance.refresh();
      }
      return state;
    },
    teamSave: (input) =>
      saveSerially(async () => {
        if (input.rules !== undefined) core(input.rules, 350);
        if (input.standingInstructions !== undefined)
          core(input.standingInstructions, 900);
        // Validate both the pointer and native project before changing any settings.
        const adopted = input.homeThreadId
          ? await readTeamThread(bb, input.homeThreadId)
          : null;
        if (adopted && !adopted.available)
          throw new Error(
            "This home chat is archived or unavailable. Choose an available chat.",
          );
        if (input.enabled) {
          let chief = engine.chief() ?? engine.enable(input.name, false);
          // Repair the half-enabled state left by an earlier failed bootstrap.
          if (!chief.homeThreadId) engine.store.saveSetting("enabled", false);
          if (input.name)
            chief = engine.saveMember(chief, {
              name: input.name,
              avatar: { ...chief.avatar, initials: input.name.slice(0, 1) },
            });
          if (input.homeThreadId)
            chief = engine.home(chief, input.homeThreadId, adopted!.projectId!);
          if (input.standingInstructions !== undefined)
            engine.saveStanding(chief, input.standingInstructions);
          if (input.rules !== undefined) engine.saveRules(input.rules);
          try {
            await prepare(true);
            engine.store.saveSetting("enabled", true);
          } catch (error) {
            engine.store.saveSetting("enabled", false);
            engine.changed();
            throw error;
          }
        } else {
          turnOrigins.clear();
          engine.store.saveSetting("enabled", false);
        }
        engine.changed();
        return { ok: true as const };
      }),
    askNora: (input) =>
      saveSerially(async () => {
        if (!engine.enabled())
          throw new Error("Team is off. Enable Team in settings to ask Nora.");
        // Resolve the current home on the server so rollover never sends to an old chat.
        await prepare();
        if (!engine.enabled())
          throw new Error("Team is off. Enable Team in settings to ask Nora.");
        const chief = engine.chief();
        if (!chief?.homeThreadId || chief.availability !== "available")
          throw new Error(
            "Nora's home chat is unavailable. Check Team settings.",
          );
        const sent = await bb.sdk.threads.send({
          threadId: chief.homeThreadId,
          mode: "queue-if-active",
          input: [{ type: "text", text: input.text, mentions: [] }],
        });
        return {
          threadId: chief.homeThreadId,
          queued: sent.delivery === "queued",
        };
      }),
    // A tap that carries consent, step 1: a one-time request; the tray sends
    // its words through the chief home's composer (src/team/gestures.ts).
    // A tray tap's calls come from bb's app; another plugin's is refused
    // before it can open, use or use up a request.
    openOwnerGesture: async (input, owner) => {
      refusePlugins(owner);
      engine.requireEnabled();
      if (input.kind === "clearAll") await prepare();
      const chief = engine.chief();
      if (!chief?.homeThreadId || chief.availability !== "available")
        throw new Error("Nora's home chat is unavailable. Check Team settings.");
      return { ...gestures.open(input, chief.homeThreadId, gestureText(input)), threadId: chief.homeThreadId };
    },
    ownerGestureState: (input) => ({ state: gestures.state(input.requestId) }),
    answerAsk: async ({ gesture, ...input }, owner) => {
      refusePlugins(owner);
      // An answer that takes effect at once needs the owner's composer
      // message (gesture); an RPC call alone, from any client, is refused.
      // (A stale one answers nothing: the engine says why.)
      const asked = engine.store.get("ask", input.askId);
      const tap = engine.stale(asked, input.revision) === null && answerTakesEffect(asked, input.option)
        ? gestures.take(gesture, { kind: "answerAsk", askId: input.askId, revision: input.revision, option: input.option })
        : owner;
      const result = engine.answer(
        input,
        tap.consent({
          kind: "ask",
          askId: input.askId,
          revision: input.revision,
          option: input.option,
        }),
      );
      // A Review ask's Send back: the task isn't ready any more. A ship ask's
      // Deny leaves its task as it is, as it does for one without a taskId.
      if (
        isMergeAsk(result.ask) &&
        result.ask.state === "answered" &&
        result.ask.answer?.option === "secondary"
      )
        service.store.update(result.ask.taskId, {
          readyAt: null,
          readyNote: null,
        });
      await settle();
      // Settling may have retired it (stale-asks.ts): answer with the ask as it is now.
      const current = engine.store.get("ask", result.ask.id);
      // A ship confirm shows the plugin-read facts; a failed read is retried when it opens.
      try {
        const ask = await withShipFacts(current);
        return { ...result, ask, message: ask.closedReason ?? result.message };
      } catch (error) {
        return { ...result, ask: current, message: error instanceof Error ? error.message : String(error) };
      }
    },
    openAskConfirm: async (input) => {
      const ask = engine.store.get("ask", input.askId);
      if (ask.revision !== input.revision || ask.state !== "confirming")
        throw new Error("This ask changed; check it again");
      // Opening the confirm wakes a stopped sandbox to read its commits.
      const shown = await withShipFacts(ask, { wake: true });
      // Retired instead of read: there's no confirm to open, and its card says why.
      if (shown.state !== "confirming") throw new Error(shown.closedReason ?? "This ask changed; check it again");
      return engine.openConfirm(shown.id, shown.revision);
    },
    confirmAsk: async (input, owner) => {
      refusePlugins(owner);
      const ask = engine.store.get("ask", input.askId);
      // A Review ask confirms in Harbormaster's Merge form, never here.
      if (isMergeAsk(ask)) throw new Error("Open Harbormaster’s merge confirmation in the task chat");
      if (ask.revision !== input.revision || ask.state !== "confirming") throw new Error(CONFIRM_CHANGED);
      // The confirm is the owner's tap only with their composer message (gesture), taken once, before anything is read.
      const tap = gestures.take(input.gesture, { kind: "confirmAsk", askId: input.askId, revision: input.revision });
      // One task, one use: the head the owner confirms is the head read now,
      // and it must still be the one the confirm showed.
      if (shipConfirm(ask) && perItem(ask.scope!)) {
        if (ask.revision !== input.revision) throw new Error("This ask changed; check it again");
        const shown = ask.work?.[0];
        if (!shown) throw new Error("Check the commits this ship covers, then confirm again");
        const now = await readShipWork(runtime, ask, { wake: true });
        if (!sameHeads(shown.repos, now[0]!.repos)) {
          engine.recordWork(ask.id, ask.revision, now);
          throw new Error("The task's commits changed while this confirm was open. Check the new head and confirm again");
        }
      }
      // Bound to the exact revision and the option the confirm restates.
      const result = engine.confirm(
        input.askId,
        input.revision,
        input.confirmToken,
        tap.consent({
          kind: "ask",
          askId: input.askId,
          revision: input.revision,
          option: ask.answer?.option ?? "",
        }),
      );
      await settle();
      return result;
    },
    cancelAskConfirm: (input) =>
      engine.cancelConfirm(input.askId, input.revision),
    cancelHeldSend: (input) =>
      engine.cancelHeldSend(input.askId, input.revision),
    reconfirmAsk: async (input, owner) => {
      const ask = engine.store.get("ask", input.askId);
      const result = engine.reconfirm(
        input.askId,
        input.revision,
        owner.consent({
          kind: "ask",
          askId: input.askId,
          revision: input.revision,
          option: ask.answer?.option ?? "",
        }),
      );
      await settle();
      return result;
    },
    resumeTeamMember: (input) => {
      engine.requireEnabled();
      engine.saveMember(engine.store.get("member", input.memberId), {
        status: "active",
      });
      engine.changed();
      return { ok: true as const };
    },
    revokeAsk: (input) => {
      engine.revoke(input.askId);
      return { ok: true as const };
    },
    // Clear all, after its one confirm: the owner's tap, proven by their
    // composer message (gesture), makes the consent for each card here, and
    // nowhere else (no RPC call alone, agent tool or CLI command has it).
    confirmClearAll: async (input, owner) => {
      refusePlugins(owner);
      const tap = gestures.take(input.gesture, { kind: "clearAll", items: input.items });
      await prepare();
      return cleanup.start(input.items, tap);
    },
    undoClearAll: (input) => cleanup.cancel(input.jobId),
  });
  /**
   * A ship ask waiting for its confirm, whether or not it names its task in
   * taskId (Review asks for pull requests use the merge form).
   */
  const shipConfirm = (ask: Ask) => isShipScopeAsk(ask) && ask.state === "confirming";
  /**
   * Record the plugin-read ship facts on a confirm that has none yet. An ask
   * no answer could make usable is retired instead (stale-asks.ts), so its
   * facts are never read and its confirm never opens.
   */
  async function withShipFacts(ask: Ask, options: { wake?: boolean } = {}): Promise<Ask> {
    const [retired] = retireStaleAsks(runtime, engine, [ask]);
    if (retired) return retired;
    if (!shipConfirm(ask) || ask.work !== null) return ask;
    const work = await readShipWork(runtime, ask, options);
    // The ask may have moved on while a stopped sandbox woke (Cancel, say).
    const current = engine.store.get("ask", ask.id);
    if (current.revision !== ask.revision) return current;
    return engine.recordWork(ask.id, ask.revision, work);
  }
  /**
   * Where each task of a ship scope lands, as the owner names it: its
   * project's name (else its repository) and its base branch. Empty unless
   * Harbormaster has every one of them.
   */
  const shipTargets = (taskIds: readonly string[]): ShipTarget[] => {
    let orchestrators: ReturnType<typeof service.store.orchestrators> | null = null;
    const projectName = (id: string) =>
      runtime.projects?.get(id)?.name ??
      (orchestrators ??= service.store.orchestrators()).find((o) => o.projectId === id)?.projectName ??
      null;
    const targets = taskIds.flatMap((id) => {
      const task = service.store.get(id);
      if (!task) return [];
      const project = (task.boatProject && projectName(task.boatProject)) || task.repo;
      return [{ project, baseBranch: task.baseBranch }];
    });
    return targets.length === taskIds.length ? targets : [];
  };
  /** Where a member's ask may show: Team's work chats plus its live task chats. */
  const askThreads = (memberId: string) => {
    const threads = engine.workThreads(memberId);
    const home = engine.store.get("member", memberId).homeThreadId;
    if (home)
      for (const task of service.store.list({ orchestratorThreadId: home, statuses: ["starting", "running", "idle", "failed"], limit: 1000 }))
        if (task.threadId) threads.add(task.threadId);
    return threads;
  };
  const actor = (threadId: string) => {
    const member = engine.memberForThread(threadId);
    if (!member || member.status !== "active")
      throw new Error("This chat is not an active team member");
    return member;
  };
  function tool<S extends z.ZodType>(
    name: string,
    description: string,
    parameters: S,
    run: (value: z.infer<S>, threadId: string, signal?: AbortSignal) => unknown | Promise<unknown>,
  ) {
    bb.agents.registerTool({
      name,
      description,
      instructions: TEAM_TOOL_RULES,
      parameters,
      execute: async (value, ctx) => {
        try {
          actor(ctx.threadId);
          const result = await run(value, ctx.threadId, ctx.signal);
          await prepare();
          await flush();
          engine.changed();
          return {
            content: [{ type: "text" as const, text: JSON.stringify(result) }],
          };
        } catch (error) {
          return {
            content: [
              {
                type: "text" as const,
                text: error instanceof Error ? error.message : String(error),
              },
            ],
            isError: true,
          };
        }
      },
    });
  }
  tool(
    "team_directory",
    "Read the team directory: names, roles and home chats.",
    z.object({}),
    () => engine.store.list("member").filter((m) => m.status !== "archived"),
  );
  tool(
    "team_board",
    "Read assignments, waiting asks and delivery receipts. Read before acting on a relay; never poll or sleep.",
    z.object({}),
    () => engine.state(workbench),
  );
  tool(
    "team_standing_read",
    "Read full standing instructions and shared team rules.",
    z.object({}),
    (_, threadId) => ({
      standing: actor(threadId).standingInstructions,
      rules: engine.store.setting("rules", ""),
    }),
  );
  tool(
    "team_assign",
    "Assign work, consult for advice, or notify a member. Project work goes to its project lead. Work requires doneWhen.",
    assignmentInputSchema,
    (value, threadId) => engine.assign(value, actor(threadId).id, threadId),
  );
  tool(
    "team_start",
    "Start a delivered assignment once. A duplicate start returns its current state.",
    z.object({ assignmentId: z.string() }),
    (v, t) => engine.start(v.assignmentId, actor(t).id),
  );
  tool(
    "team_progress",
    "Record one self-reported progress line. It never counts as a result.",
    z.object({ assignmentId: z.string(), text: z.string().max(400) }),
    (v, t) => engine.progress(v.assignmentId, actor(t).id, v.text),
  );
  tool(
    "team_wait",
    "Declare waiting with a reason and timeout. Never sleep or poll.",
    z.object({
      assignmentId: z.string(),
      reason: z.string().min(1).max(400),
      until: z.string().datetime(),
    }),
    (v, t) => engine.wait(v.assignmentId, actor(t).id, v.reason, v.until),
  );
  tool(
    "team_report",
    "Close an assignment with a structured result. Done work needs evidence; otherwise partial.",
    z.object({ assignmentId: z.string(), result: resultSchema }),
    (v, t) => engine.report(v.assignmentId, actor(t).id, v.result),
  );
  tool(
    "team_create_ask",
    "Ask the user a scoped question. Every option's label says its outcome in a few words (\"Restart the staging API\", not \"Approve\" or \"Apply\"); the owner's button shows it in full. Recommend exactly one option (recommended: true) and say why in recommendedBecause: the card shows \"Recommended: <option> because <why>\" and makes that option the primary button. Every risky action requires confirmation; the user may deny it. threadId defaults to the asking member's home chat; otherwise it must be a chat that member owns work in (an open assignment's chat, or a live task chat it orchestrates). For a guard such as boat_ship, scope it to the action class (ship), the exact target (the task id) and the member who acts; the guard checks the grant itself after the owner's tray tap, and the plugin labels its approve button with where the work lands (\"Ship to <project> <base>\"). A ship ask for work the owner already approved in the chief's chat (the same tasks, unchanged since) comes back answered: call boat_ship. The chief may ask for a project lead with that lead's memberId, so the grant is the lead's.",
    askToolInputSchema,
    async (v, t) => {
      const m = actor(t);
      if (v.options.filter((o) => o.recommended).length !== 1)
        throw new Error("Mark exactly one option recommended: true (the one you would pick) and say why in recommendedBecause");
      // Only the chief asks for someone else, and only for a current project lead.
      const asker = v.memberId === m.id ? m : m.kind === "lead" ? engine.store.list("member").find((x) => x.id === v.memberId && x.kind === "project-lead" && x.status === "active") : undefined;
      if (!asker) throw new Error("Ask as yourself (the chief may also ask for an active project lead)");
      if (v.assignmentId) engine.owned(v.assignmentId, asker.id);
      // An ask shows only where its member works: its home, an open assignment's
      // chat, or a live task chat it orchestrates from its home. Never a chat it
      // merely names, so an agent can't put its ask in front of another one's work.
      // A ship scope names tasks this member runs from its home, so its confirm
      // can show what Harbormaster knows about them, not the agent's words.
      if (v.scope?.actionClass === SHIP_ACTION)
        for (const target of v.scope.targets) {
          const task = service.store.get(target);
          if (!task || !asker.homeThreadId || task.orchestratorThreadId !== asker.homeThreadId)
            throw new Error(`A ship ask names tasks ${asker === m ? "you run" : "that lead runs"} from ${asker === m ? "your" : "its"} home chat, and ${target} isn't one`);
        }
      // Any other ask that names its task is a pull request review: the owner's
      // tray opens the Merge form for it (isMergeAsk). A task that delivers by
      // push has no pull request to merge, so only a ship ask names one.
      if (v.taskId && !isShipScopeAsk(v)) {
        const task = service.store.get(v.taskId);
        if (!task || task.delivery !== "pr" || task.role === "review")
          throw new Error(`taskId is for a pull request review, and ${v.taskId} has no pull request. Leave taskId out; to ship it, scope the ask to ship with ${v.taskId} as its target.`);
      }
      if (v.threadId !== null && !askThreads(asker.id).has(v.threadId))
        throw new Error(`An ask shows in ${asker === m ? "your" : "that lead's"} home chat or a chat ${asker === m ? "you own" : "it owns"} work in, and ${v.threadId} is neither. Leave threadId out to use the home chat.`);
      let result = engine.createAsk({ ...v, ...shipLabels(v, shipTargets(v.scope?.actionClass === SHIP_ACTION ? v.scope.targets : [])) });
      if (asker !== m) engine.store.event(result.id, "asked-for", m.id, engine.at(), { memberId: asker.id });
      // Already approved in the chief's chat, for these exact tasks as they are now (§5.13): no new tap.
      if (v.scope?.actionClass === SHIP_ACTION) {
        const approvals = await approvalsCovering(runtime, engine, v.scope.targets);
        // The final gate, then the answer, with nothing awaited in between.
        if (approvals && approvalsHold(runtime, engine, approvals)) {
          result = engine.answerFromApprovals(result.id, approvals);
          // Answered only with one approving option; otherwise the ask waits for the owner as usual.
          if (result.state === "answered")
            return {
              ask: result,
              link: `ask/${result.id}`,
              approved: `The owner already approved this in the chief's chat (${approvals.map((p) => p.id).join(", ")}), and the work hasn't changed since. Call boat_ship now: it checks that approval itself.`,
            };
        }
      }
      return { ask: result, link: `ask/${result.id}` };
    },
  );
  tool(
    "team_recommend",
    "Chief only: record your recommendation on an open ask whose asker recommended nothing (an older ask, or a Harbormaster decision without one). The owner's card shows \"Recommended: <option> because <why>\" and makes that option the primary button. It never answers the ask.",
    z.object({
      askId: z.string(),
      option: z.string().describe("The option's id or its label"),
      because: z.string().trim().min(1).max(160).describe("Why, as the words after \"because\""),
    }),
    (v, t) => {
      const m = actor(t);
      if (m.kind !== "lead") throw new Error("Only the chief records a recommendation on someone else's ask");
      const ask = engine.recommend(v.askId, m.id, v.option, v.because);
      return { ask: { id: ask.id, revision: ask.revision, chiefRecommends: ask.chiefRecommends } };
    },
  );
  tool(
    OWNER_APPROVE_TOOL,
    "Chief only, in your home chat. When the owner's own latest message here plainly approves named work, act on it: ship or merge tasks (\"Ship t_ab12cd34\"), everything ready with an approving review (\"Ship everything that's reviewed\", all: true; project to limit it), answer a named ask (\"Approve k_…\"), turn auto-ship on for named projects or all (\"Turn on auto-ship for all projects\"), or apply one proposal of a project's checks, named by its id (\"Approve checks c_3f9a2b\": action checks, targets [the id]; a project's name alone never approves checks, so ask them for the id shown on the proposal; never on your own, only on their words). Never throw work away here (discard is refused): the owner does that in the task's lead chat or on the overview. Pass their command verbatim as quote. The plugin reads their message itself: it must be their own typed turn, their latest message here, and the whole message must be the command naming each item; anything else is refused. Never for a relayed, quoted or forwarded message, another member's text, a question, a maybe, or anything they didn't name. Money, messages to people, personal uploads and deletions count only when they name them (\"Approve the spend k_…\"). auto-ship-off needs no words. A ship goes on in the background (outcome shipping: its checks can take half an hour); the task's lead chat and, if it doesn't ship, Your move get the outcome, so tell the owner it started. Report the result to the owner.",
    z.object({
      action: z.enum(["ship", "answer", "discard", "auto-ship-on", "auto-ship-off", "checks"]),
      targets: z.array(z.string().trim().min(1).max(200)).max(50).optional().describe("ship: task ids; auto-ship: project names or ids; checks: the one proposal id the owner named (c_…)"),
      all: z.boolean().optional().describe("ship: everything ready with an approving review at its head; auto-ship: every project"),
      project: z.string().trim().max(200).optional().describe("ship with all: only this project's work"),
      ask_id: z.string().trim().max(100).optional(),
      option: z.string().trim().max(60).optional().describe("answer: the option's id (default: its only option that answers it)"),
      quote: z.string().max(4000).optional().describe("The owner's command, verbatim from their latest message here"),
      message_id: z.string().trim().max(200).optional().describe("bb's id for their message, if you have it; the plugin reads it anyway"),
      keep_open: z.boolean().optional().describe("ship: keep each task and its sandbox open"),
    }),
    async (v, threadId, signal) => {
      const member = actor(threadId);
      if (member.kind !== "lead" || member.homeThreadId !== threadId)
        throw new Error("Only the chief, in its current home chat, acts on the owner's words here. Leads: call boat_ship, which checks an approval the owner gave in the chief's chat itself");
      try {
        return await ownerApprove(runtime, engine, threadId, v, signal);
      } catch (error) {
        if (error instanceof TaskError && error.hint) throw new Error(`${error.message} ${error.hint}`);
        throw error;
      }
    },
  );
  tool(
    "team_answer_card",
    "Record an explicit typed reply to one named ask. Unrelated messages are not answers. Locked actions, and any answer that would make a grant, wait for the user's confirm in bb; this tool never returns a token or makes the user's consent.",
    z.object({
      askId: z.string(),
      revision: z.number().int(),
      option: z.string(),
      text: z.string().max(4000),
      quote: z.string().trim().min(1).max(4000),
    }),
    async (v, threadId) => {
      // The dispatch hook's initiator and senderThreadId (MessageDispatchHookContext):
      // bb's own record of who sent this turn, the one sender signal this SDK has.
      const origin = turnOrigins.get(threadId);
      if (origin?.initiator !== "user" || origin.senderThreadId !== null)
        throw new Error(
          "Only an explicit reply in a user-started turn can answer this ask",
        );
      const ask = engine.store.get("ask", v.askId);
      if (
        ask.threadId !== threadId &&
        engine.chief()?.homeThreadId !== threadId
      )
        throw new Error("This ask is not shown in this chat");
      // Outline items carry only {id, preview, role, attachmentSummary}: no sender.
      const outline = (await bb.sdk.threads.conversationOutline({
        threadId,
        role: "user",
      } as never)) as { items?: { preview?: string }[] };
      const latest = outline.items?.at(-1);
      if (
        turnOrigins.get(threadId) !== origin ||
        !origin.input.includes(v.quote) ||
        !latest?.preview?.includes(v.quote) ||
        /^\[(team|boat|bb message)/.test(latest.preview)
      )
        throw new Error(
          "Quote the answer from the latest user message in this chat",
        );
      return engine.answer({ ...v, surface: "tool" }, "typed reply");
    },
  );
  tool(
    "team_grant_use",
    "Consume a scoped, unexpired, single-use grant the user confirmed in bb, immediately before performing an approved action. Held sends cannot run early.",
    z.object({
      grantId: z.string(),
      actionClass: z.string(),
      target: z.string(),
    }),
    (v, t) => engine.useGrant(v.grantId, actor(t).id, v.actionClass, v.target),
  );
  tool(
    "team_effect_report",
    "Record observed evidence that an answered action ran. Do asks close only after this verification; never infer success from the user's answer.",
    z.object({ askId: z.string(), evidence: z.string().min(1).max(3000) }),
    (v, t) => engine.effectRan(v.askId, actor(t).id, v.evidence),
  );
  function dispatch(
    context: MessageDispatchHookContext,
  ):
    | { action: "proceed" }
    | { action: "wait"; reason: string }
    | { action: "reject"; message: string } {
    // The tray's message for a tap (src/team/gestures.ts): proven, it goes on
    // into the chat as usual; any other message with this plugin's
    // submission is refused, and isn't sent.
    const gesture = gestures.prove(context);
    if (gesture !== null && gesture !== "proven") return { action: "reject", message: gesture.refused };
    // A new message from the owner in the chief's home, starting a turn, added to one or queued
    // behind one: fresh words decide, so every unused approval from earlier words goes (§5.13).
    // First, whether or not Team is on: retiring never waits for anything. A tap's message is a
    // tap, not new words.
    try {
      if (gesture === null && engine.chief()?.homeThreadId === context.thread.id && ownerWroteIn(context)) engine.voidUnusedApprovals(NEW_OWNER_WORDS);
    } catch (error) {
      bb.log.warn(`Team couldn't retire approvals after the owner's message: ${error instanceof Error ? error.message : String(error)}`);
    }
    if (!engine.enabled()) return { action: "proceed" };
    const member = recipientMember(context.thread.id);
    if (context.attempt === "start-turn") {
      turnOrigins.set(context.thread.id, {
        initiator: context.initiator,
        senderThreadId: context.senderThreadId,
        input: context.input.text,
      });
      engine.store.saveSetting(
        `countTurn:${context.thread.id}`,
        context.initiator === "agent" || context.initiator === "system",
      );
    }
    const nonces = context.input.text.match(/\bn_[a-f0-9]{16}\b/g) ?? [];
    const relaysOnly =
      nonces.length > 0 &&
      !context.input.text.replace(/\[team ·[\s\S]*?\[\/team\]/g, "").trim();
    if (
      !relaysOnly ||
      context.initiator === "user" ||
      context.initiator === "mixed"
    )
      return { action: "proceed" };
    if (member && (member.pauseRequested || member.status === "paused"))
      return {
        action: "wait",
        reason: "This member is paused. Resume in Team settings to continue.",
      };
    if (
      member &&
      (member.status === "archived" || member.availability !== "available")
    )
      return {
        action: "wait",
        reason: "This team member's chat is unavailable. Delivery is waiting.",
      };
    if (
      nonces.every((n) =>
        engine.store.setting(`seen:${context.thread.id}:${n}`, false),
      )
    )
      return {
        action: "reject",
        message: "Already delivered. Check the board for the current state.",
      };
    return { action: "proceed" };
  }
  bb.events.on("message.dispatched", (payload) => {
    if (!engine.enabled()) return;
    const text = JSON.stringify(payload.entry);
    for (const receipt of engine.store.list("receipt")) {
      if (text.includes(receipt.nonce))
        engine.store.saveSetting(
          `seen:${receipt.threadId}:${receipt.nonce}`,
          true,
        );
    }
  });
  bb.events.on("thread.idle", (payload: unknown) => {
    if (!engine.enabled()) return;
    const t = (payload as { thread?: { id?: string } }).thread?.id;
    if (t) {
      turnOrigins.delete(t);
      try {
        const text = (payload as { lastAssistantText?: string })
          .lastAssistantText;
        if (text && engine.chief()?.homeThreadId === t) {
          engine.store.saveSetting(
            "chiefPreview",
            text.replace(/\s+/g, " ").slice(0, 160),
          );
          engine.changed();
        }
        const result = parseTeamResult(text ?? "");
        if (result) {
          const work = engine.store
            .list("assignment")
            .find(
              (a) =>
                a.id === result.assignmentId &&
                a.threadId === t &&
                a.status === "running",
            );
          if (work) engine.report(work.id, work.assignee, result.result);
        }
        engine.idle(t);
        void flush().catch((error) => mirror.problem("delivery", t, error));
      } catch (error) {
        mirror.problem("result", t, error);
      }
    }
  });
  bb.events.on("thread.active", (payload: unknown) => {
    const t = (payload as { thread?: { id?: string } }).thread?.id;
    if (!t || !engine.enabled()) return;
    const counted = engine.store.setting(`countTurn:${t}`, false);
    engine.store.saveSetting(`countTurn:${t}`, false);
    if (!counted) return;
    for (const a of engine.store
      .list("assignment")
      .filter((a) => a.threadId === t && a.status === "running")) {
      const turns = a.turns + 1;
      if (turns > a.maxTurns || a.deadline <= engine.at()) {
        engine.updateAssignment(
          a,
          { status: "closed", outcome: "expired" },
          "expired",
          "team",
        );
        engine.incident("Work reached its budget", a.id);
      } else engine.updateAssignment(a, { turns }, "turn", "team");
    }
  });
  // Interrupted sends stay visible after restart; never claim a delivery.
  if (engine.enabled())
    for (const r of engine.store
      .list("receipt")
      .filter((r) => r.state === "sending")) {
      engine.store.put("receipt", { ...r, state: "uncertain" }, 0);
      engine.incident("A team message needs delivery checked", r.assignmentId);
    }
  return {
    engine,
    relevance,
    cleanup,
    dispatch,
    prepare,
    flush,
    settle,
    get workbench() {
      return workbench;
    },
    /** The chief tile's block, counting the same Your move rows Today draws. */
    sidebar() {
      return engine.enabled()
        ? engine.sidebar(readYourMove())
        : undefined;
    },
    configure(
      threadId: string,
      metadata: Record<string, unknown>,
      tasksBeforeAsking: number,
    ) {
      const member = engine.memberForThread(threadId);
      if (!member) return null;
      const chief = engine.chief()!;
      const instructions =
        member.kind === "project-lead"
          ? projectLeadInstructions({
              member,
              chief,
              project: parseOrchestratorProject(metadata.project),
              tasksBeforeAsking,
              goal: !!metadata.continuationGoal,
              rules: engine.store.setting("rules", ""),
            })
          : memberInstructions(
              member,
              chief,
              engine.store
                .list("member")
                .filter((m) => m.status !== "archived"),
              engine.store.list("assignment"),
              engine.store.setting("rules", ""),
            );
      return { tools: TEAM_TOOLS, instructions };
    },
  };
}
export type TeamRuntime = ReturnType<typeof createTeamRuntime>;
