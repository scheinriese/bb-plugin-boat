import { syncProjectLeads } from "./leads.ts";
import {
  boundText,
  NATIVE_ASK_LIMITS,
  nativeAskText,
  nativeOption,
  nativeRecommendation,
} from "./native-ask.ts";
import { mergeRecommendation, reviewFacts, reviewKey } from "./review-recommendation.ts";
import { isMergeAsk, optionLabel, type Assignment, type Ask, type Member, type Receipt } from "../../contract-team.ts";
import type { Runtime } from "../runtime.ts";
import type { TeamEngine } from "./engine.ts";
import { deliveringDecision } from "../decision-answers.ts";
import { deliveryOf, RETIRED_MERGED } from "./stale-asks.ts";
import { reopenedAsks, RETIRED_TASK_CANCELLED, RETIRED_TASK_CLOSED } from "./relevance.ts";

/** A Review ask's Merge button, as its outcome: "Merge PR #12 into main". */
export function mergeLabel(prUrl: string | null, baseBranch: string | null) {
  const pr = prUrl?.match(/\/pull\/(\d+)/)?.[1];
  return `Merge ${pr ? `PR #${pr}` : "the pull request"} into ${baseBranch ?? "its base branch"}`;
}

/** The monitor and Team actions mirror native records. Sidebar reads never do. */
export function createTeamMirror(runtime: Runtime, engine: TeamEngine) {
  const { service, bb } = runtime;
  const versions = new Map<string, string>();
  const reported = new Set<string>();
  function problem(kind: string, key: string, error: unknown) {
    const fingerprint = `${kind}:${key}`;
    if (reported.has(fingerprint)) return;
    reported.add(fingerprint);
    bb.log.warn(
      `Team ${kind} mirror failed (${error instanceof Error ? error.name : "Error"})`,
    );
    try {
      engine.incident(
        `A ${kind} could not be shown in Team. The original work is still available in Cloud work and activity.`,
        null,
      );
      engine.changed();
    } catch {
      /* A damaged Team record must not disable native orchestration. */
    }
  }
  engine.store.onInvalid = (kind, id, error) => problem(kind, id, error);
  function guard(kind: string, key: string, run: () => void) {
    try {
      engine.store.transaction(run);
    } catch (error) {
      problem(kind, key, error);
    }
  }
  async function sync(chief: Member, members: Member[]) {
    const { current, registrations } = await syncProjectLeads(
      runtime,
      engine,
      members,
      problem,
    );
    const memberByThread = new Map<string, Member>([
      [chief.homeThreadId!, chief],
    ]);
    for (const member of members)
      if (
        member.kind === "specialist" &&
        member.status !== "archived" &&
        member.homeThreadId
      )
        memberByThread.set(member.homeThreadId, member);
    for (const member of current.values())
      memberByThread.set(member.homeThreadId!, member);
    const projectByThread = new Map(
      registrations.map((r) => [r.threadId, r.projectId]),
    );
    const memberFor = (threadId: string | null, projectId?: string | null) =>
      memberByThread.get(threadId ?? "") ??
      current.get(projectByThread.get(threadId ?? "") ?? projectId ?? "") ??
      chief;
    const enabledAt = engine.ensureEnabledAt(chief);
    const recentSince = new Date(
      engine.now().getTime() - 24 * 3600000,
    ).toISOString();
    const tasks = [
      ...service.store.list({
        statuses: ["starting", "running", "idle", "failed"],
        limit: 1000,
      }),
      ...service.store.list({
        statuses: ["done", "cancelled"],
        updatedSince: recentSince,
        limit: 1000,
      }),
    ];
    const tasksById = new Map(tasks.map((t) => [t.id, t]));
    const historical = new Set(
      tasks
        .filter(
          (t) => t.readyAt && Date.parse(t.readyAt) <= Date.parse(enabledAt),
        )
        .map((t) => t.id),
    );
    const beforeTeam = tasks
      .filter(
        (t) =>
          historical.has(t.id) &&
          t.role !== "review" &&
          !["done", "cancelled"].includes(t.status),
      )
      .map((t) => ({
        taskId: t.id,
        title: t.title.slice(0, 200),
        threadId: t.threadId,
        readyAt: t.readyAt!,
      }));
    if (
      JSON.stringify(beforeTeam) !==
      JSON.stringify(engine.store.setting("beforeTeam", []))
    ) {
      engine.store.saveSetting("beforeTeam", beforeTeam);
      engine.changed();
    }
    // Read each Team kind once. Hidden projection copies stay available to audit/get,
    // but are no longer parsed or rewritten on every monitor sweep.
    const assignments = engine.store.list("assignment");
    const byTask = new Map<string, Assignment>();
    const memberById = new Map(members.map((m) => [m.id, m]));
    const replacement = (id: string) => {
      const member = memberById.get(id);
      return member?.kind === "project-lead"
        ? current.get(member.orchestratorProjectId ?? "")
        : undefined;
    };
    const pendingByAssignment = new Map<string, Receipt[]>();
    const memberByHome = new Map(
      members.filter((m) => m.homeThreadId).map((m) => [m.homeThreadId!, m]),
    );
    for (const receipt of engine.store.list("receipt")) {
      if (receipt.state !== "pending" || !receipt.assignmentId) continue;
      const group = pendingByAssignment.get(receipt.assignmentId) ?? [];
      group.push(receipt);
      pendingByAssignment.set(receipt.assignmentId, group);
    }
    for (let a of assignments) {
      if (
        a.id.startsWith("a_native") &&
        a.taskIds.every((id) => !tasksById.has(id) || historical.has(id))
      ) {
        guard("cloud task", a.id, () =>
          engine.updateAssignment(
            a,
            { hiddenFromTeam: true },
            "task-hidden",
            "team",
          ),
        );
        continue;
      }
      guard("assignment", a.id, () => {
        const assignee = replacement(a.assignee);
        const requester = replacement(a.requester);
        const watchers = [
          ...new Set(a.watchers.map((id) => replacement(id)?.id ?? id)),
        ];
        if (
          (assignee && assignee.id !== a.assignee) ||
          (requester && requester.id !== a.requester) ||
          JSON.stringify(watchers) !== JSON.stringify(a.watchers)
        )
          a = engine.updateAssignment(
            a,
            {
              assignee: assignee?.id ?? a.assignee,
              requester: requester?.id ?? a.requester,
              watchers,
              threadId:
                a.threadId === memberById.get(a.assignee)?.homeThreadId
                  ? (assignee?.homeThreadId ?? a.threadId)
                  : a.threadId,
            },
            "lead-synced",
            "team",
          );
        // Assignment ownership and its unsent outbox move in this same savepoint.
        // Also repair receipts left on an old home by earlier partial migrations.
        for (const receipt of pendingByAssignment.get(a.id) ?? []) {
          const old = memberByHome.get(receipt.threadId);
          const next = old ? replacement(old.id) : undefined;
          if (!next?.homeThreadId || next.homeThreadId === receipt.threadId)
            continue;
          engine.store.put(
            "receipt",
            { ...receipt, threadId: next.homeThreadId, updatedAt: engine.at() },
            0,
          );
        }
        for (const taskId of a.taskIds) byTask.set(taskId, a);
      });
    }
    const asks = engine.store.list("ask");
    const byDecision = new Map(
      asks
        .filter((a) => a.legacyDecisionId)
        .map((a) => [a.legacyDecisionId!, a]),
    );
    // A pull request task's Review asks. A ship ask may name its task too, but
    // it never stands in for the Review ask.
    const asksByTask = new Map<string, Ask[]>();
    // Retired for a closed pull request that was reopened since: it no longer
    // stands for its task, so a fresh Review ask can be raised (it stays retired).
    const reopened = reopenedAsks(engine);
    for (const ask of asks)
      if (isMergeAsk(ask)) {
        const group = asksByTask.get(ask.taskId) ?? [];
        group.push(ask);
        asksByTask.set(ask.taskId, group);
      }
    const decisions = service.store.decisions({
      statuses: ["open"],
      limit: 1000,
    });
    const decisionsById = new Map(decisions.map((d) => [d.id, d]));
    const taskTitle = (decision: (typeof decisions)[number]) => {
      const id = decision.askedByTaskId ?? decision.taskIds[0];
      return id
        ? (tasksById.get(id) ?? service.store.get(id))?.title ?? null
        : null;
    };
    for (const decision of decisions)
      guard("project decision", decision.id, () => {
        const text = nativeAskText(decision, taskTitle(decision));
        // The orchestrator's own recommendation: its option is the primary
        // button, with "Recommended: … because …" on the card.
        const recommendation = nativeRecommendation(decision);
        const recommends = (o: { id: string }) =>
          recommendation !== null && o.id === String(recommendation.index);
        // Each option whole (labels cut at 100 by 0.3.0 get their full text back).
        const native = (o: { id: string; label: string }) => {
          const index = Number(o.id);
          const text = decision.options[index];
          return Number.isInteger(index) && text !== undefined ? nativeOption(decision.question, text) : null;
        };
        const adopted = byDecision.get(decision.id);
        if (adopted) {
          // Asks adopted before this mapping were cut mid-word, or carried no
          // recommendation. Rewrite only the words and the recommendation of an
          // ask still open; its options, answer and grants stay put, and the
          // new revision turns any tap on the old wording stale.
          const because = recommendation?.because ?? "";
          if (
            adopted.state === "open" &&
            (adopted.title !== text.title ||
              adopted.unblocks !== text.unblocks ||
              adopted.context !== text.context ||
              adopted.recommendedBecause !== because ||
              adopted.options.some(
                (o) =>
                  o.recommended !== recommends(o) ||
                  (native(o) !== null && (o.fullLabel ?? null) !== native(o)!.fullLabel),
              ))
          ) {
            const next = engine.putAsk(adopted, {
              ...text,
              recommendedBecause: because,
              options: adopted.options.map((o) => ({ ...o, ...(native(o) ?? {}), recommended: recommends(o) })),
            });
            asks[asks.indexOf(adopted)] = next;
            byDecision.set(decision.id, next);
          }
          return;
        }
        const member = memberFor(decision.orchestratorThreadId);
        const options = decision.options.length
          ? decision.options
          : [decision.recommendation.trim() || "Answer in your own words"];
        const ask = engine.createAsk({
          memberId: member.id,
          threadId: decision.orchestratorThreadId,
          ...text,
          verb: "Decide",
          options: options.slice(0, 8).map((o, i) => ({
            id:
              !decision.options.length && !decision.recommendation.trim()
                ? "free-text"
                : String(i),
            ...nativeOption(decision.question, o),
            tier: "confirm",
            recommended: recommendation?.index === i,
          })),
          recommendedBecause: recommendation?.because ?? "",
          secondary: "Not now",
          confirmLabel: "Apply this project decision",
          legacyDecisionId: decision.id,
        });
        asks.push(ask);
        byDecision.set(decision.id, ask);
      });
    for (const key of versions.keys())
      if (!tasksById.has(key)) versions.delete(key);
    for (const task of tasks) {
      if (task.role === "review" || historical.has(task.id)) continue;
      // Its review: id, verdict and the head it approved, so a new verdict or
      // new commits update its Review ask's recommendation.
      const review = reviewFacts(service.store, task);
      // Include the few mutable display fields in case native updates share a millisecond.
      const version = JSON.stringify([
        reviewKey(review),
        task.updatedAt,
        task.readyAt,
        task.status,
        task.prUrl,
        task.title,
        task.finishedAt,
        task.unshipped,
        memberFor(task.orchestratorThreadId, task.boatProject).id,
        // A retired Review ask whose pull request reopened: sync once more, to raise a fresh one.
        (asksByTask.get(task.id) ?? []).flatMap((a) => (reopened.has(a.id) ? [a.id] : [])),
      ]);
      if (versions.get(task.id) === version) continue;
      guard("cloud task", task.id, () => {
        const member = memberFor(task.orchestratorThreadId, task.boatProject);
        let linked = byTask.get(task.id);
        const assignmentId = "a_native" + task.id.replace(/^t_/, "");
        // A previously hidden projection may become current again when native work resumes.
        if (
          !linked &&
          engine.store
            .db()
            .prepare(
              "SELECT 1 FROM team_records WHERE kind='assignment' AND id=?",
            )
            .get(assignmentId)
        )
          linked = engine.store.get("assignment", assignmentId);
        const merged = service.store.latestEvent(task.id, "merged");
        const done = task.status === "done" || task.status === "cancelled";
        // Shipped to its base branch since its last turn: nothing is left to
        // do, so its mirror stops being open work. The task and its sandbox
        // stay as they are; a new turn opens the mirror again.
        const shipped =
          !done &&
          task.status === "idle" &&
          task.delivery === "push" &&
          service.shippedSinceLastTurn(task)
            ? service.store.latestEvent(task.id, "shipped")
            : null;
        const status =
          done || shipped
            ? "closed"
            : task.readyAt
              ? "needs-user"
              : task.status === "failed"
                ? "paused"
                : task.status === "running"
                  ? "running"
                  : "waiting";
        const outcome = done
          ? task.status === "cancelled"
            ? "cancelled"
            : merged
              ? "done"
              : "partial"
          : shipped
            ? "done"
            : null;
        const result = merged
          ? {
              status: "done" as const,
              summary: "Pull request merged",
              delivered: task.prUrl ?? "Pull request",
              evidence: merged.text,
              files: [],
              openQuestions: "none",
            }
          : shipped
            ? {
                status: "done" as const,
                summary: "Shipped",
                delivered: `Commits on ${task.baseBranch ?? "its base branch"}`,
                evidence: shipped.text.slice(0, 3000),
                files: [],
                openQuestions: "none",
              }
            : (linked?.result ?? null);
        if (!linked)
          linked = engine.store.put("assignment", {
            id: assignmentId,
            rootId: assignmentId,
            parentId: null,
            depth: 0,
            origin: { kind: "user", id: "user", source: "Harbormaster task" },
            // The member whose chat runs the task (the chief for its own or
            // unknown ones), like Your move: never the chief's open work for a
            // lead's task.
            requester: member.id,
            assignee: member.id,
            watchers: [],
            mode: "work",
            title: task.title.slice(0, 120),
            brief: task.brief.slice(0, 12000) || task.title,
            doneWhen: "Task result with evidence and owner review",
            dedupeKey: null,
            wallHours: 72,
            status,
            outcome,
            result,
            lastProgress: task.readyNote,
            taskIds: [task.id],
            decisionIds: [],
            threadId: member.homeThreadId,
            continues: 0,
            turns: task.turns,
            maxTurns: 1000,
            treeTurnLimit: 1000,
            waitUntil: null,
            deadline: new Date(
              Date.parse(task.createdAt) + 72 * 3600000,
            ).toISOString(),
            revision: 0,
            createdAt: task.createdAt,
            updatedAt: task.updatedAt,
          });
        else if (linked.id === assignmentId)
          linked = engine.updateAssignment(
            linked,
            {
              status,
              outcome,
              result,
              hiddenFromTeam: false,
              assignee: member.id,
              requester: member.id,
              threadId: member.homeThreadId,
              turns: task.turns,
              lastProgress: task.readyNote,
            },
            "task-synced",
            "team",
          );
        byTask.set(task.id, linked);
        if (
          task.status === "idle" &&
          task.readyAt &&
          task.delivery === "pr" &&
          task.prUrl
        ) {
          const previous = asksByTask.get(task.id) ?? [];
          // Merge is recommended only while the task's independent review
          // approved the head it has now (src/team/review-recommendation.ts).
          const recommendation = mergeRecommendation(review);
          // Review asks already open follow the review: a later approval adds
          // the recommendation, a newer verdict or new commits take it away.
          for (const [index, open] of previous.entries())
            if (
              open.state === "open" &&
              open.verb === "Review" &&
              open.taskId === task.id &&
              (open.recommendedBecause !== recommendation.because ||
                open.options.some((o) => o.id === "merge" && o.recommended !== recommendation.recommended))
            ) {
              const next = engine.putAsk(open, {
                options: open.options.map((o) => (o.id === "merge" ? { ...o, recommended: recommendation.recommended } : o)),
                recommendedBecause: recommendation.because,
              });
              previous[index] = next;
              // The ask pass below works from this list: keep it at the new revision.
              const at = asks.indexOf(open);
              if (at >= 0) asks[at] = next;
            }
          if (
            !previous.some(
              (a) =>
                ["open", "confirming", "verifying"].includes(a.state) ||
                (a.createdAt >= task.readyAt! && !reopened.has(a.id)),
            )
          ) {
            const ask = engine.createAsk({
              memberId: member.id,
              taskId: task.id,
              assignmentId: linked.id,
              threadId: task.threadId,
              title: ("Review and merge " + task.title).slice(0, 80),
              verb: "Review",
              unblocks: "Shipping the finished work",
              context: task.readyNote ?? task.title,
              options: [
                {
                  id: "merge",
                  label: mergeLabel(task.prUrl, task.baseBranch),
                  effect: `Merge the pull request into ${task.baseBranch ?? "its base branch"}. It can't be undone.`,
                  tier: "confirm",
                  recommended: recommendation.recommended,
                },
              ],
              recommendedBecause: recommendation.because,
              secondary: "Send back",
              confirmLabel: "Merge the pull request",
            });
            asks.push(ask);
            previous.push(ask);
            asksByTask.set(task.id, previous);
          }
        }
        versions.set(task.id, version);
      });
    }
    for (let ask of asks)
      guard("ask", ask.id, () => {
        const member = replacement(ask.memberId);
        if (
          member &&
          member.id !== ask.memberId &&
          ["open", "confirming", "verifying"].includes(ask.state)
        ) {
          // A scope still waiting for the owner moves with its ask: the grant
          // it makes is the new lead's, and the ask shows in the new lead's chat.
          const old = memberById.get(ask.memberId);
          const moves = ask.state !== "verifying";
          ask = engine.putAsk(ask, {
            memberId: member.id,
            ...(moves && ask.scope
              ? { scope: { ...ask.scope, members: ask.scope.members.map((id) => (id === ask.memberId ? member.id : id)) } }
              : {}),
            ...(moves && old?.homeThreadId && ask.threadId === old.homeThreadId && member.homeThreadId
              ? { threadId: member.homeThreadId }
              : {}),
          });
        }
        // A Review ask follows its pull request task. A ship ask follows all
        // its targets instead, even when it names one in taskId (finished-asks.ts,
        // stale-asks.ts, review-recommendation.ts).
        if (
          isMergeAsk(ask) &&
          !["answered", "superseded", "withdrawn", "retired"].includes(ask.state)
        ) {
          const task =
            tasksById.get(ask.taskId) ?? service.store.get(ask.taskId);
          // Its task closed: the question no longer needs the owner, and
          // retires with what became of it (merged, cancelled or closed). A
          // merge in its hold finishes or refuses on its own.
          const closed = task?.status === "cancelled" || task?.status === "done";
          if (closed && !ask.after.heldUntil && ["open", "confirming", "verifying"].includes(ask.state))
            engine.retire(
              ask.id,
              ask.revision,
              deliveryOf(service, task) === "shipped" ? RETIRED_MERGED : task.status === "cancelled" ? RETIRED_TASK_CANCELLED : RETIRED_TASK_CLOSED,
              { cause: "task", tasks: [task.id] },
            );
          else if (
            !task ||
            closed ||
            (historical.has(ask.taskId) && ask.verb === "Review") ||
            (task && !task.readyAt && task.status !== "idle")
          )
            // Merged already: its card says so (stale-asks.ts); otherwise the closed state's usual line.
            engine.putAsk(ask, { state: "superseded", closedReason: deliveryOf(service, task ?? null) === "shipped" ? RETIRED_MERGED : null });
        }
        if (!ask.legacyDecisionId) return;
        const decision =
          decisionsById.get(ask.legacyDecisionId) ??
          service.store.decision(ask.legacyDecisionId);
        if (!decision || decision.status !== "open") {
          if (["open", "confirming", "verifying"].includes(ask.state))
            engine.putAsk(ask, { state: "superseded" });
          return;
        }
        if (ask.state !== "answered") return;
        // The overview, the tray or Your move is delivering an answer for it
        // right now: never a second one. The next sync finds it answered.
        if (deliveringDecision(decision.id)) return;
        // Closing and writing the outbox share a transaction. Restarting cannot lose
        // the relay or enqueue another answer for this decision.
        // The lead gets its own question back, not the concise tray title.
        if (decision.orchestratorThreadId)
          engine.queueDecisionAnswer(
            ask,
            decision.orchestratorThreadId,
            boundText(decision.question.trim(), NATIVE_ASK_LIMITS.effect),
          );
        // The whole option the owner chose, never its 0.3.0 copy.
        const answer =
          ask.answer?.text.trim() ||
          optionLabel(ask.options.find((o) => o.id === ask.answer?.option) ?? { label: "" }) ||
          "Answered";
        service.store.resolveDecision(decision.id, "answered", answer, true);
      });
  }
  return { sync, problem };
}
