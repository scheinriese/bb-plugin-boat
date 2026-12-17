// Root registers this alongside the existing RPC helpers.
import { mergeRpcContract, type PullRequestFacts } from "../contract-merge.ts";
import { getPullRequest, mergePullRequest } from "./github.ts";
import { createMergeInteractions, mergeGeneration } from "./merge-interaction.ts";
import { TaskError } from "./service.ts";
import { refuse } from "./rpc.ts";
import type { Runtime } from "./runtime.ts";
import type { Task } from "./store.ts";
import { registerOwnerRpc } from "./owner-consent.ts";
import { waitOut } from "./team/consent.ts";
import { isMergeAsk } from "../contract-team.ts";

/**
 * Merge a task's pull request at exactly `facts.head` (gh's
 * --match-head-commit; never --admin, --auto or --delete-branch) under the
 * task's claim, after `guard`, and close it once GitHub says MERGED. The
 * owner's Merge and auto delivery (src/auto-ship.ts) both come here. A guard
 * may return its last word, a synchronous check called with nothing awaited
 * between it and the merge request (auto-ship's kill switch, the final
 * consent gate for an approval from the chief's chat).
 */
export async function mergeTaskPullRequest(runtime: Pick<Runtime, "service" | "changed">, id: string, facts: PullRequestFacts, signal: AbortSignal | undefined, guard: (task: Task) => Promise<void | (() => void)>, approval = "approved"): Promise<"merged" | "queued"> {
  const { service } = runtime;
  let generation = "";
  let confirmedMerged = false;
  await service.withMergeClaim(id, async (task) => {
    const last = await guard(task);
    const live = await service.prepareToMerge(task, signal);
    generation = mergeGeneration(task);
    // The guard's last word, then the merge request, with nothing awaited in between.
    live();
    if (last) last();
    await mergePullRequest(facts, signal);
    service.store.addEvent(id, "merge-submitted", `GitHub accepted the merge request for PR #${facts.number}; ${approval} HEAD ${facts.head}`);
    // gh can enqueue a PR under repository rules. Only actual MERGED is shipped.
    const after = await getPullRequest(facts.repo, facts.url, signal).catch(() => {
      throw new TaskError("GitHub accepted the merge request, but its final status couldn't be verified. Check the pull request on GitHub before trying again.", "merge_unverified");
    });
    if (after.state !== "MERGED") {
      service.store.addEvent(id, "merge-queued", `PR #${facts.number} was submitted to GitHub; merge is not yet confirmed`);
      return;
    }
    confirmedMerged = true;
    service.store.addEvent(id, "merged", `Merged PR #${facts.number} into ${facts.baseBranch}; ${approval} HEAD ${facts.head}`);
  });
  // No close under the claim; new work during the GitHub call stays open.
  const current = service.mustGet(id);
  if (confirmedMerged && mergeGeneration(current) === generation) {
    // Synchronous conditional transition: no await can close newly started work.
    service.store.transition(id, ["idle"], { status: "done", finishedAt: new Date().toISOString(), readyAt: null }, { promptId: current.promptId });
  }
  runtime.changed();
  return confirmedMerged ? "merged" : "queued";
}

export function registerMergeRpc(runtime: Runtime): void {
  const { bb, service } = runtime;
  const interactions = createMergeInteractions({
    getTask: (id) => service.mustGet(id),
    latestReview: (id) => service.store.latestEvent(id, "review")?.text ?? null,
    facts: (task, signal) => getPullRequest(task.repo!, task.prUrl!, signal),
    requestInput: (request, options) => bb.ui.requestInput(request, options),
    async merge(id, facts, signal, guard) {
      await mergeTaskPullRequest(runtime, id, facts, signal, guard);
    },
    record: (id, kind, text) => { service.store.addEvent(id, kind, text); },
    changed: () => runtime.changed(),
    report: (threadId, text) => runtime.tellOrchestrator(threadId, text),
  });
  bb.onDispose(() => interactions.dispose());
  // A UI handler: the overview's Merge and the tray's Merge, the one channel
  // for the owner's consent (src/owner-consent.ts).
  registerOwnerRpc(bb, mergeRpcContract, {
    requestMerge: (input, owner) => refuse(async () => {
      const approve = (taskId: string, requestId: string) => owner.consent({ kind: "task", taskId, action: "merge", requestId });
      const team = runtime.team;
      if (input.teamAsk && !team?.engine.enabled())
        throw new TaskError("Team is disabled. Review the merge again.", "merge_approval_stale");
      if (team?.engine.enabled()) {
        await team.prepare();
        const engine = team.engine;
        let ask = input.teamAsk
          ? engine.store.get("ask", input.teamAsk.id)
          : engine.store.list("ask").find((a) => isMergeAsk(a) && a.taskId === input.id && ["open", "confirming"].includes(a.state));
        // Only a Review ask confirms in the Merge form: a ship ask names its task too.
        if (input.teamAsk && (!ask || !isMergeAsk(ask) || ask.taskId !== input.id || ask.revision !== input.teamAsk.revision || !["open", "confirming"].includes(ask.state)))
          throw new TaskError("This ask changed; review the merge again.", "merge_approval_stale");
        if (ask) {
          if (ask.state === "open") ask = engine.answer({ askId: ask.id, revision: ask.revision, option: "merge", text: "", surface: input.from === "chat" ? "strip" : "today" }, owner.consent({ kind: "ask", askId: ask.id, revision: ask.revision, option: "merge" })).ask;
          // The hold below moves the ask on; the guard and the confirm follow it.
          let approval = ask;
          const previousMerge = service.store.latestEvent(input.id, "merged");
          let approved = false;
          const guard = () => {
            engine.requireEnabled();
            const current = engine.store.get("ask", approval.id);
            if (current.revision !== approval.revision || current.state !== "confirming")
              throw new TaskError("This ask changed; review the merge again.", "merge_approval_stale");
          };
          try {
            return { ...interactions.request(input, approve, {
              approvalKey: JSON.stringify([approval.id, approval.revision]),
              guard,
              approved(requestId, consent) {
                engine.acceptMergeConfirmation(approval.id, approval.revision, requestId, consent);
                approved = true;
              },
              // From the ask's own Merge… (the tray, the strip, Today's ask
              // row): 30 seconds with Cancel and a push notice, like a held
              // send. A page's Merge (the overview's, Today's merge row, the
              // task card) is the owner's own form and has no hold (§5.11).
              hold: input.teamAsk ? async (facts, signal) => {
                guard();
                try {
                  approval = engine.holdEffect(approval.id, approval.revision);
                } catch {
                  throw new TaskError("This ask changed; review the merge again.", "merge_approval_stale");
                }
                const until = approval.after.heldUntil!;
                const task = service.mustGet(input.id);
                void runtime.notify?.({
                  title: `Merging in ${Math.round(engine.holdMs / 1000)} s: ${task.title}`,
                  body: `PR #${facts.number} into ${facts.baseBranch} (head ${facts.head.slice(0, 7)}). Cancel it in the tray.`,
                  threadId: approval.threadId ?? task.threadId ?? task.orchestratorThreadId ?? "",
                }).catch((error: unknown) => bb.log.warn(`merge notice: ${error instanceof Error ? error.message : String(error)}`));
                try {
                  await waitOut(engine.holdMs, signal);
                } catch {
                  engine.releaseHold(approval.id, until);
                  throw new TaskError("The merge stopped during its hold. Nothing was merged.", "merge_cancelled");
                }
                try {
                  approval = engine.claimHold(approval.id, until);
                } catch {
                  throw new TaskError("Not merged: the owner cancelled it in the tray.", "merge_cancelled");
                }
              } : undefined,
              finished() {
                const current = engine.store.get("ask", approval.id);
                if (!approved && current.state === "confirming" && current.revision === approval.revision)
                  engine.putAsk(current, { state: "open", answer: null });
                if (approved) {
                  const merged = service.store.latestEvent(input.id, "merged");
                  if (merged && JSON.stringify(merged) !== JSON.stringify(previousMerge)) {
                    engine.store.event(current.id, "effect-reported", "Harbormaster", engine.at(), { evidence: "GitHub reports the pull request merged" });
                    engine.putAsk(current, { after: { ...current.after, ranAt: merged.at } });
                  } else engine.incident("An approved merge needs its outcome checked", current.assignmentId);
                }
              },
            }), teamAskId: ask.id };
          } catch (error) {
            engine.cancelConfirm(ask.id, ask.revision);
            throw error;
          }
        }
      }
      return interactions.request(input, approve);
    }),
    pullRequestFacts: (input) => refuse(async () => {
      const task = service.mustGet(input.id);
      return task.repo && task.prUrl ? getPullRequest(task.repo, task.prUrl) : null;
    }),
  });
}
