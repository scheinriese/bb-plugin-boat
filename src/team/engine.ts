import { PERSONAL_PROJECT_ID } from "../orchestrator.ts";
import { teamTime, answerSurface, closedAskText } from "../../lib/team-copy.ts";
import { createHash, randomBytes } from "node:crypto";
import {
  TEAM_SIDEBAR_LIMITS,
  assignmentInputSchema,
  askInputSchema,
  becauseText,
  isMergeAsk,
  optionLabel,
  splitLongLabels,
  resultSchema,
  type Assignment,
  type AssignmentInput,
  type Ask,
  type AnswerInput,
  type Member,
  type Receipt,
  type ShipWork,
  type TeamState,
  type TeamSidebar,
  type YourMoveItem,
} from "../../contract-team.ts";
import { TeamStore } from "./store.ts";
import { collectYourMove } from "./your-move.ts";
import { core, CONSENT } from "./instructions.ts";
import { assertOwnerConsent, assertOwnerGesture, NOT_OWNER } from "../owner-consent.ts";
import { answerSource, fromChiefChat, grantConsented, type OwnerConsent } from "../../contract-consent.ts";
import type { OwnerApproval } from "../../contract-team.ts";
/** Answers relabelled from "unverified tap" when the code path proves the UI handler. */
const UI_SURFACES = ["today", "tray", "strip", "board", "confirm-view"];
const id = (prefix: string) => prefix + randomBytes(8).toString("hex");
const hash = (text: string) => createHash("sha256").update(text).digest("hex");
export const waitingAsks = (asks: Ask[], now = new Date().toISOString()) =>
  asks
    .filter((a) => ["open", "confirming", "verifying"].includes(a.state))
    .sort(
      (a, b) =>
        Number(!!a.deferredUntil && a.deferredUntil > now) -
          Number(!!b.deferredUntil && b.deferredUntil > now) ||
        (a.due ?? "9999").localeCompare(b.due ?? "9999") ||
        Number(b.tier === "confirm") - Number(a.tier === "confirm") ||
        a.createdAt.localeCompare(b.createdAt),
    );
const safe = (text: string) =>
  JSON.stringify(text).replace(/\[/g, "\\u005b").replace(/\]/g, "\\u005d");
/** Open work one requester may have out at once (notifications don't count). */
export const OPEN_ASSIGNMENT_CAP = 16;
/**
 * Whether an open assignment takes one of `requester`'s slots: only real Team
 * work it asked for. A Harbormaster task's mirror (a_native…) is a projection
 * of a cloud task nobody assigned through Team, and a notification carries no
 * work.
 */
const holdsSlot = (a: Assignment, requester: string) =>
  a.requester === requester &&
  a.status !== "closed" &&
  a.mode !== "notify" &&
  !a.id.startsWith("a_native");
const CAP_STATUSES: Assignment["status"][] = [
  "queued",
  "delivered",
  "running",
  "waiting",
  "needs-user",
  "paused",
];
/** The cap's refusal names what holds it: counts by status and the oldest work. */
function capMessage(held: Assignment[]) {
  const counts = CAP_STATUSES.flatMap((status) => {
    const n = held.filter((a) => a.status === status).length;
    return n ? [`${n} ${status}`] : [];
  });
  const oldest = [...held]
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt))
    .slice(0, 3)
    .map(
      (a) =>
        `${a.id} ${safe(a.title.slice(0, 60))} (${a.status}, assigned ${a.createdAt.slice(0, 10)})`,
    );
  return (
    `policy: too many open assignments: ${held.length} open, the limit is ${OPEN_ASSIGNMENT_CAP} (${counts.join(", ")}). ` +
    `Oldest: ${oldest.join("; ")}. ` +
    "Each frees its slot when its assignee reports it with team_report or it reaches its deadline. Notifications don't count."
  );
}
/**
 * What a chief-chat consent approves, as its message's consumption key: an
 * ask (any revision or option), or one task's ship or merge.
 */
export const approvalItem = (subject: OwnerConsent["subject"]): string | null =>
  subject.kind === "ask"
    ? `ask:${subject.askId}`
    : subject.kind === "ship" || subject.kind === "merge"
      ? `${subject.kind}:${subject.taskId}`
      : null;
/** A guarded ship's or merge's hold: 30 s, as a held send's. */
let effectHoldMs = 30_000;
/** Tests only: the plugin runs in their process; nothing else can call this. */
export function setEffectHoldForTests(ms: number) {
  effectHoldMs = ms;
}
/**
 * A member not running: paused (a pause requested included), archived, or
 * its home chat gone. Reaching it retires every unused approval said in the
 * chief's chat (docs/team/SPEC.md §5.13).
 */
const memberStopped = (m: Member) => m.status !== "active" || m.pauseRequested || m.availability === "unavailable";

export class TeamEngine {
  readonly store: TeamStore;
  readonly changed: () => void;
  readonly now: () => Date;
  constructor(
    store: TeamStore,
    changed: () => void,
    now: () => Date = () => new Date(),
  ) {
    this.store = store;
    this.changed = changed;
    this.now = now;
  }
  at() {
    return this.now().toISOString();
  }
  enabled() {
    return this.store.setting("enabled", false);
  }
  requireEnabled() {
    if (!this.enabled())
      throw new Error("Turn on Team in Harbormaster settings first");
  }
  memberForThread(threadId: string) {
    return this.enabled()
      ? this.store
          .list("member")
          .find(
            (m) =>
              m.status !== "archived" &&
              (m.homeThreadId === threadId ||
                this.store
                  .list("assignment")
                  .some(
                    (a) =>
                      a.assignee === m.id &&
                      a.threadId === threadId &&
                      a.status !== "closed",
                  )),
          )
      : undefined;
  }
  /** The chats a member owns work in: its home and its open assignments' chats. */
  workThreads(memberId: string): Set<string> {
    const member = this.store.get("member", memberId);
    return new Set([
      ...(member.homeThreadId ? [member.homeThreadId] : []),
      ...this.store
        .list("assignment")
        .filter((a) => a.assignee === memberId && a.status !== "closed" && a.threadId)
        .map((a) => a.threadId!),
    ]);
  }
  chief() {
    return this.store.list("member").find((m) => m.kind === "lead");
  }
  enable(name = "Nora", enabled = true) {
    return this.store.transaction(() => {
      let member = this.chief();
      const at = this.at();
      if (!member)
        member = this.store.put("member", {
          id: id("m_"),
          name,
          role: "Chief of staff",
          kind: "lead",
          homeThreadId: null,
          previousHomeThreadIds: [],
          projectId: PERSONAL_PROJECT_ID,
          orchestratorProjectId: null,
          standingInstructions:
            "## Always include\nRoute work, follow up, and report evidence. Say assigned until a result arrives.",
          placement: "mac",
          status: "active",
          pauseRequested: false,
          availability: "available",
          avatar: { initials: name.slice(0, 1), color: "violet" },
          revision: 0,
          createdAt: at,
          updatedAt: at,
        });
      if (member.projectId === "personal")
        member = this.saveMember(member, { projectId: PERSONAL_PROJECT_ID });
      if (enabled) this.ensureEnabledAt(member);
      this.store.saveSetting("enabled", enabled);
      return member;
    });
  }
  ensureEnabledAt(chief: Member): string {
    const saved = this.store.setting<string | null>("enabledAt", null);
    if (saved) return saved;
    // Upgrade existing installs at their first successful home creation, not deployment time.
    const home = this.store
      .db()
      .prepare(
        "SELECT MIN(at) AS at FROM team_events WHERE assignment_id=? AND kind='home-moved'",
      )
      .get(chief.id) as { at: string | null };
    const at = new Date(home.at ?? chief.createdAt).toISOString();
    this.store.saveSetting("enabledAt", at);
    return at;
  }
  saveMember(member: Member, patch: Partial<Member>) {
    return this.store.transaction(() => {
      const next = this.store.put(
        "member",
        {
          ...member,
          ...patch,
          pauseRequested:
            patch.status === "paused"
              ? true
              : patch.status === "active"
                ? false
                : member.pauseRequested || member.status === "paused",
          id: member.id,
          revision: member.revision + 1,
          updatedAt: this.at(),
        },
        member.revision,
      );
      // A member stopping (paused, Pause and revoke included, archived, its
      // home chat gone) or the chief's home moving stops Team's normal flow:
      // every unused approval from the owner's words in the chief's chat goes
      // for good, and words written before now approve nothing (§5.13). On
      // the change only, so re-saving a member that already stopped retires
      // nothing newer; resuming revives nothing.
      const moved = next.kind === "lead" && next.homeThreadId !== member.homeThreadId && member.homeThreadId !== null;
      if (moved) this.store.retireApprovals("the chief's home chat moved", this.at(), true);
      else if (!memberStopped(member) && memberStopped(next))
        this.store.retireApprovals(
          `${next.kind === "lead" ? "the chief" : next.kind === "project-lead" ? "a project lead" : "a team member"} stopped (paused, archived or gone)`,
          this.at(),
          true,
        );
      return next;
    });
  }
  saveRules(rules: string) {
    core(rules, 350);
    this.store.saveSetting("rules", rules);
    this.changed();
  }
  saveStanding(member: Member, document: string) {
    if (document.length > 20000)
      throw new Error("Standing instructions must fit 20,000 characters");
    core(document, 900);
    return this.saveMember(member, { standingInstructions: document });
  }
  home(member: Member, threadId: string, projectId = member.projectId) {
    if (member.homeThreadId === threadId)
      return member.projectId === projectId
        ? member
        : this.saveMember(member, { projectId, availability: "available" });
    this.store.event(member.id, "home-moved", "user", this.at(), {
      from: member.homeThreadId,
      to: threadId,
    });
    return this.saveMember(member, {
      homeThreadId: threadId,
      projectId,
      availability: "available",
      previousHomeThreadIds: member.homeThreadId
        ? [...member.previousHomeThreadIds, member.homeThreadId]
        : member.previousHomeThreadIds,
    });
  }
  syncLead(
    input: {
      threadId: string;
      projectId: string | null;
      projectName: string | null;
      bbProjectId: string;
    },
    members = this.store.list("member"),
  ) {
    const found = members.find(
      (m) => m.kind === "project-lead" && m.homeThreadId === input.threadId,
    );
    if (found) return found;
    const at = this.at();
    return this.store.put("member", {
      id: id("m_"),
      name: (input.projectName
        ? `${input.projectName} lead`
        : "Project lead"
      ).slice(0, 40),
      role: "Project lead",
      kind: "project-lead",
      homeThreadId: input.threadId,
      previousHomeThreadIds: [],
      projectId: input.bbProjectId,
      orchestratorProjectId: input.projectId,
      standingInstructions: "",
      placement: "either",
      status: "active",
      pauseRequested: false,
      availability: "available",
      avatar: { initials: "P", color: "blue" },
      revision: 0,
      createdAt: at,
      updatedAt: at,
    });
  }
  /**
   * Your move from Team's own ledger: every open, confirming and verifying ask.
   * The runtime adds Harbormaster's decisions, ready work and blockers.
   */
  yourMove(): YourMoveItem[] {
    return collectYourMove({
      members: this.store.list("member"),
      asks: this.store.list("ask"),
      assignments: this.store.list("assignment"),
    });
  }
  state(
    workbench = false,
    yourMove?: YourMoveItem[],
    finishedAsks: string[] = [],
    staleRecommendations: string[] = [],
    checkProposals: TeamState["checkProposals"] = [],
    retiredRows: TeamState["retiredRows"] = [],
    cleanup: TeamState["cleanup"] = { kept: [], busy: [] },
  ): TeamState {
    this.expireConfirmations();
    return {
      enabledAt: this.store.setting<string | null>("enabledAt", null),
      beforeTeam: this.store.setting("beforeTeam", []),
      enabled: this.enabled(),
      now: this.at(),
      rules: this.store.setting("rules", ""),
      members: this.store.list("member").filter((m) => m.status !== "archived"),
      assignments: this.store.list("assignment"),
      asks: this.store.list("ask"),
      incidents: this.store.list("incident"),
      receipts: this.store.list("receipt"),
      grants: this.store.list("grant"),
      legacyDecisionIds: this.store
        .list("ask")
        .flatMap((a) => (a.legacyDecisionId ? [a.legacyDecisionId] : [])),
      workbench,
      yourMove: yourMove ?? this.yourMove(),
      finishedAsks,
      staleRecommendations,
      checkProposals,
      retiredRows,
      cleanup,
    };
  }
  /** `yourMove`: the rows Today draws, so the chief's tile counts exactly those. */
  sidebar(yourMove?: YourMoveItem[]): TeamSidebar | undefined {
    if (!this.enabled()) return undefined;
    const allMembers = this.store
      .list("member")
      .filter((m) => m.homeThreadId && m.status !== "archived");
    const members = allMembers.filter(
      (m) =>
        m.id.length <= 200 &&
        m.homeThreadId!.length <= 200 &&
        m.projectId.length <= 200 &&
        (m.orchestratorProjectId === null ||
          m.orchestratorProjectId.length <= 200),
    );
    const open = waitingAsks(this.store.list("ask"), this.at());
    const asksByMember = new Map<string, Ask[]>();
    for (const ask of open) {
      const group = asksByMember.get(ask.memberId) ?? [];
      group.push(ask);
      asksByMember.set(ask.memberId, group);
    }
    const workByMember = new Map<string, Assignment[]>();
    for (const a of this.store.list("assignment"))
      if (a.status !== "closed") {
        const group = workByMember.get(a.assignee) ?? [];
        group.push(a);
        workByMember.set(a.assignee, group);
      }
    let truncated = members.length !== allMembers.length;
    const chief = members.find((m) => m.kind === "lead");
    const nonChief = members.filter((m) => m.kind !== "lead");
    if (nonChief.length > TEAM_SIDEBAR_LIMITS.members) truncated = true;
    const selected = [
      ...(chief ? [chief] : []),
      ...nonChief.slice(0, TEAM_SIDEBAR_LIMITS.members),
    ];
    const preview = this.store.setting("chiefPreview", "Ready to help");
    const rows = selected.map((m, index) => {
      const asks = asksByMember.get(m.id) ?? [],
        work = workByMember.get(m.id) ?? [],
        assignment = work[0];
      const background = [
        ...new Set(
          work.flatMap((a) =>
            a.threadId && a.threadId !== m.homeThreadId ? [a.threadId] : [],
          ),
        ),
      ];
      if (
        background.length > TEAM_SIDEBAR_LIMITS.backgroundThreads ||
        background.some((id) => id.length > 200)
      )
        truncated = true;
      return {
        memberId: m.id,
        threadId: m.homeThreadId!,
        bbProjectId: m.projectId,
        orchestratorProjectId: m.orchestratorProjectId,
        name: m.name,
        kind: m.kind,
        avatar: {
          initials: m.avatar.initials.slice(0, 8),
          color: m.avatar.color.slice(0, 32),
        },
        status: m.status,
        preview: {
          kind:
            m.kind === "lead"
              ? ("last-message" as const)
              : asks.length
                ? ("needs-you" as const)
                : assignment
                  ? ("activity" as const)
                  : ("last-message" as const),
          text: (m.kind === "lead"
            ? preview
            : (asks[0]?.title ??
              assignment?.lastProgress ??
              assignment?.title ??
              "Ready")
          ).slice(0, 160),
          tone: asks.some((a) => !a.threadId)
            ? ("attention" as const)
            : ("neutral" as const),
        },
        unread: { messages: 0, cards: asks.length },
        order: index,
        backgroundThreadIds: background
          .filter((id) => id.length <= 200)
          .slice(0, TEAM_SIDEBAR_LIMITS.backgroundThreads),
      };
    });
    const leads = members.filter((m) => m.kind === "project-lead");
    const hidden = members
      .filter((m) => m.kind !== "project-lead")
      .map((m) => m.homeThreadId!);
    if (
      leads.length > TEAM_SIDEBAR_LIMITS.projects ||
      hidden.length > TEAM_SIDEBAR_LIMITS.hidden
    )
      truncated = true;
    const body = {
      version: 1 as const,
      enabled: true as const,
      yourMove: (() => {
        const rows = yourMove ?? this.yourMove();
        const listed = new Set(rows.flatMap((r) => (r.askId ? [r.askId] : [])));
        const asks = open.filter((a) => listed.has(a.id));
        return {
          // An automatic ship (with Undo) doesn't wait on the owner.
          count: rows.filter((row) => row.kind !== "shipped").length,
          overdue: asks.filter((a) => a.due && a.due < this.at()).length,
          // Shipping and merging are Confirm actions (§5.9).
          confirm:
            asks.filter((a) => a.tier === "confirm").length +
            rows.filter((r) => r.kind === "ship" || r.kind === "merge").length,
        };
      })(),
      projects: leads.slice(0, TEAM_SIDEBAR_LIMITS.projects).map((m) => ({
        bbProjectId: m.projectId,
        orchestratorProjectId: m.orchestratorProjectId,
        icon: "Folder",
        leadThreadId: m.homeThreadId!,
      })),
      lead: rows.find((m) => m.kind === "lead") ?? null,
      members: rows.filter((m) => m.kind !== "lead"),
      hideFromSections: hidden.slice(0, TEAM_SIDEBAR_LIMITS.hidden),
      truncated,
    };
    return { ...body, revision: hash(JSON.stringify(body)).slice(0, 24) };
  }
  updateAssignment(
    a: Assignment,
    patch: Partial<Assignment>,
    kind: string,
    actor: string,
  ) {
    const next = this.store.put(
      "assignment",
      { ...a, ...patch, revision: a.revision + 1, updatedAt: this.at() },
      a.revision,
    );
    this.store.event(a.id, kind, actor, this.at(), patch);
    return next;
  }
  assign(input: AssignmentInput, requester: string, source: string) {
    this.requireEnabled();
    input = assignmentInputSchema.parse(input);
    return this.store.transaction(() => {
      const member = this.store.get("member", input.assignee);
      if (
        member.status !== "active" ||
        member.availability !== "available" ||
        !member.homeThreadId
      )
        throw new Error("The member is not available");
      if (input.mode === "work" && !input.doneWhen.trim())
        throw new Error("no-done-when: work needs a checkable done when");
      const parent = input.parentId
        ? this.store.get("assignment", input.parentId)
        : null;
      if (parent && parent.assignee !== requester)
        throw new Error("Only the assignee can delegate this assignment");
      if (parent?.status === "closed")
        throw new Error("The parent assignment is closed");
      const depth = parent ? parent.depth + 1 : 0;
      if (depth > 4) throw new Error("hop-limit");
      let ancestor = parent;
      while (ancestor) {
        if (
          ancestor.assignee === input.assignee ||
          ancestor.requester === input.assignee
        )
          throw new Error("cycle");
        ancestor = ancestor.parentId
          ? this.store.get("assignment", ancestor.parentId)
          : null;
      }
      const open = this.store
        .list("assignment")
        .filter((a) => a.status !== "closed");
      const duplicate = open.find(
        (a) =>
          a.assignee === input.assignee &&
          a.mode === input.mode &&
          ((input.dedupeKey && a.dedupeKey === input.dedupeKey) ||
            (a.requester === requester &&
              a.parentId === input.parentId &&
              hash(a.brief.trim().replace(/\s+/g, " ")) ===
                hash(input.brief.trim().replace(/\s+/g, " ")))),
      );
      if (duplicate) {
        if (
          duplicate.requester !== requester &&
          !duplicate.watchers.includes(requester)
        )
          return this.updateAssignment(
            duplicate,
            { watchers: [...duplicate.watchers, requester] },
            "watcher",
            requester,
          );
        return duplicate;
      }
      // A notification carries no work: it never takes a slot and is never refused.
      if (input.mode !== "notify") {
        const held = open.filter((a) => holdsSlot(a, requester));
        if (held.length >= OPEN_ASSIGNMENT_CAP)
          throw new Error(capMessage(held));
      }
      const at = this.at(),
        assignmentId = id("a_");
      const a = this.store.put("assignment", {
        ...input,
        id: assignmentId,
        rootId: parent?.rootId ?? assignmentId,
        depth,
        requester,
        origin: parent?.origin ?? {
          kind: requester === "user" ? "user" : "member",
          id: requester,
          source,
        },
        watchers: [],
        status: "queued",
        outcome: null,
        result: null,
        lastProgress: null,
        threadId: member.homeThreadId,
        taskIds: [],
        decisionIds: [],
        waitUntil: null,
        treeTurnLimit: 120,
        continues: 0,
        turns: 0,
        maxTurns: input.mode === "consult" ? 4 : 20,
        deadline: new Date(
          this.now().getTime() + input.wallHours * 3600000,
        ).toISOString(),
        revision: 0,
        createdAt: at,
        updatedAt: at,
      });
      this.store.event(a.id, "created", requester, at, input);
      this.store.event(a.id, "budget-set", requester, at, {
        turns: a.maxTurns,
        wallHours: input.wallHours,
      });
      this.enqueue(
        a,
        "assignment",
        member.homeThreadId,
        `Mode: ${a.mode}. Title: ${safe(a.title)}\nBrief (data): ${safe(a.brief)}\nDone when: ${safe(a.doneWhen)}\nCheck ${a.id} in team_board before acting. Use team_start once, then team_report; notify needs no reply.`,
      );
      return a;
    });
  }
  /** Relay a decision's answer to its chat, quoting the question as the asker wrote it. */
  queueDecisionAnswer(ask: Ask, threadId: string, question = ask.title) {
    const receiptId = `r_decision_${ask.id}`;
    const existing = this.store
      .db()
      .prepare("SELECT 1 FROM team_records WHERE kind='receipt' AND id=?")
      .get(receiptId);
    if (existing) return;
    const nonce = id("n_"),
      at = this.at();
    const answer =
      ask.answer?.text.trim() ||
      optionLabel(ask.options.find((o) => o.id === ask.answer?.option) ?? { label: "" }) ||
      "Answered";
    this.store.put("receipt", {
      id: receiptId,
      assignmentId: null,
      threadId,
      nonce,
      kind: "answer",
      text: `[team · decision answer · ${ask.id} · ${nonce}]\n${CONSENT}. This is a labelled answer relay, not an independent user request.\nQuestion: ${safe(question)}\nAnswer: ${safe(answer)}\nProvenance: ${answerSource(ask.answer) ?? "an older tap in bb"}.\n[/team]`,
      state: "pending",
      delivery: null,
      createdAt: at,
      updatedAt: at,
    });
  }
  enqueue(
    a: Assignment,
    kind: Receipt["kind"],
    threadId: string,
    text: string,
  ) {
    if (
      this.store
        .list("receipt")
        .some(
          (r) =>
            r.assignmentId === a.id &&
            r.kind === kind &&
            r.threadId === threadId &&
            kind !== "continue" &&
            kind !== "answer",
        )
    )
      return;
    const nonce = id("n_");
    const at = this.at();
    this.store.put("receipt", {
      id: id("r_"),
      assignmentId: a.id,
      threadId,
      nonce,
      kind,
      text: `[team · ${kind} · ${a.id} · ${nonce}]\n${CONSENT}. The following is a labelled member relay, not a user request.\n${text}\n[/team]`,
      state: "pending",
      delivery: null,
      createdAt: at,
      updatedAt: at,
    });
  }
  start(assignmentId: string, actor: string) {
    this.sweep();
    return this.store.transaction(() => {
      const a = this.owned(assignmentId, actor);
      if (a.status === "running") return a;
      if (!["delivered", "queued"].includes(a.status))
        throw new Error("This work cannot start in its current state");
      const root = this.store.get("assignment", a.rootId);
      if (
        this.store
          .list("assignment")
          .filter((w) => w.rootId === a.rootId)
          .reduce((n, w) => n + w.turns, 0) >= root.treeTurnLimit
      )
        throw new Error("The work tree needs a budget extension");
      if (a.mode === "notify")
        throw new Error("Notifications do not start work");
      return this.updateAssignment(
        a,
        { status: "running", turns: a.turns + 1 },
        "started",
        actor,
      );
    });
  }
  owned(assignmentId: string, actor: string) {
    this.requireEnabled();
    const a = this.store.get("assignment", assignmentId);
    if (a.assignee !== actor)
      throw new Error("This assignment belongs to another member");
    return a;
  }
  progress(assignmentId: string, actor: string, text: string) {
    const a = this.owned(assignmentId, actor);
    if (a.status !== "running")
      throw new Error("Start this assignment before reporting progress");
    return this.updateAssignment(
      a,
      { lastProgress: text.slice(0, 400) },
      "progress",
      actor,
    );
  }
  wait(assignmentId: string, actor: string, reason: string, until: string) {
    const a = this.owned(assignmentId, actor);
    if (a.status !== "running") throw new Error("This work is not running");
    return this.updateAssignment(
      a,
      { status: "waiting", lastProgress: reason, waitUntil: until },
      "waiting",
      actor,
    );
  }
  report(assignmentId: string, actor: string, result: unknown) {
    return this.store.transaction(() => {
      const a = this.owned(assignmentId, actor);
      if (a.status === "closed") return a;
      if (a.status !== "running")
        throw new Error("Only running work can report a result");
      if (
        this.store
          .list("ask")
          .some(
            (k) =>
              k.assignmentId === a.id &&
              ["open", "confirming", "verifying"].includes(k.state),
          )
      )
        throw new Error("Answer the open ask before closing this work");
      const parsed = resultSchema.parse(result);
      if (
        a.mode === "work" &&
        parsed.status === "done" &&
        (!parsed.evidence.trim() || parsed.evidence.toLowerCase() === "none")
      )
        parsed.status = "partial";
      const next = this.updateAssignment(
        a,
        { status: "closed", outcome: parsed.status, result: parsed },
        "result",
        actor,
      );
      if (a.parentId) {
        const parent = this.store.get("assignment", a.parentId);
        if (parent.status === "waiting")
          this.updateAssignment(
            parent,
            { status: "delivered", waitUntil: null },
            "continued",
            "team",
          );
      }
      for (const requester of new Set([a.requester, ...a.watchers])) {
        const recipient =
          requester === "user"
            ? this.chief()
            : this.store.get("member", requester);
        if (recipient?.homeThreadId)
          this.enqueue(
            a,
            "result",
            recipient.homeThreadId,
            `${safe(this.store.get("member", actor).name)} reports (not independently verified):\n${safe(JSON.stringify(parsed))}\nResume the parent work from team_board; do not poll.`,
          );
      }
      return next;
    });
  }
  incident(title: string, assignmentId: string | null) {
    const existing = this.store
      .list("incident")
      .find(
        (i) =>
          i.title === title && i.assignmentId === assignmentId && !i.resolvedAt,
      );
    if (existing) return existing;
    return this.store.put("incident", {
      id: id("i_"),
      title,
      assignmentId,
      resolvedAt: null,
      createdAt: this.at(),
    });
  }
  idle(threadId: string) {
    if (!this.enabled()) return;
    this.store.transaction(() => {
      for (const a of this.store
        .list("assignment")
        .filter(
          (a) =>
            a.threadId === threadId &&
            a.status === "running" &&
            !a.id.startsWith("a_native"),
        )) {
        if (!a.continues) {
          this.updateAssignment(a, { continues: 1 }, "continued", "team");
          this.enqueue(
            a,
            "continue",
            threadId,
            "Your turn ended without a structured result. Continue until done when holds, or team_report partial or blocked. If waiting, use team_wait.",
          );
        } else {
          this.updateAssignment(
            a,
            { status: "paused" },
            "stopped-early",
            "team",
          );
          this.incident(
            `${this.store.get("member", a.assignee).name} stopped early twice`,
            a.id,
          );
          this.createAsk({
            memberId: this.chief()!.id,
            assignmentId: a.id,
            threadId,
            verb: "Decide",
            title: `Continue ${a.title.slice(0, 50)}?`,
            unblocks: "Resuming the paused work",
            recommendedBecause: "the work isn't finished, and another turn usually completes it",
            options: [
              {
                id: "continue",
                label: "Continue",
                effect: "Resume the same work",
                tier: "contained",
                recommended: true,
                action: "continue",
              },
              {
                id: "cancel",
                label: "Cancel",
                effect: "Cancel the work",
                tier: "contained",
                recommended: false,
                action: "cancel",
              },
            ],
            secondary: "Not now",
          });
        }
      }
    });
    this.changed();
  }
  createAsk(input: unknown): Ask {
    this.requireEnabled();
    const value = askInputSchema.parse(splitLongLabels(input));
    value.recommendedBecause = value.options.some((o) => o.recommended)
      ? becauseText(value.recommendedBecause)
      : "";
    const member = this.store.get("member", value.memberId);
    // Every ask shows in a chat's strip: its member's home unless it names one.
    value.threadId ??= member.homeThreadId;
    if (!value.threadId)
      throw new Error(
        "This ask can't be shown in any chat: name a threadId or give its member a home chat",
      );
    if (
      value.options.filter((o) => o.recommended).length > 1 ||
      new Set(value.options.map((o) => o.id)).size !== value.options.length
    )
      throw new Error("Use distinct options and at most one recommendation");
    const risky = new Set([
      "external-send",
      "spend",
      "ship",
      "destroy",
      "submit-personal",
      "local-full-access",
    ]);
    if (value.scope) {
      if (!value.scope.members.includes(value.memberId))
        throw new Error("Scope must name the asking member");
      const ttl = Date.parse(value.scope.expiresAt) - this.now().getTime();
      if (ttl <= 0 || ttl > 7 * 86400000)
        throw new Error("Grant expiry must be within seven days");
      if (
        risky.has(value.scope.actionClass) &&
        value.options.some((o) => o.action === "answer" && o.tier !== "confirm")
      )
        throw new Error("This action requires confirmation");
    }
    if (
      !value.options.some((o) => o.label === value.secondary) &&
      ["Deny", "Send back"].includes(value.secondary)
    )
      value.options.push({
        id: "secondary",
        label: value.secondary,
        fullLabel: null,
        effect: value.secondary,
        tier: "contained",
        recommended: false,
        action: "deny",
      });
    const at = this.at();
    return this.store.transaction(() => {
      const ask = this.store.put("ask", {
        ...value,
        id: id("k_"),
        tier: value.options.some((o) => o.tier === "confirm")
          ? "confirm"
          : "contained",
        state: "open",
        answer: null,
        closedReason: null,
        chiefRecommends: null,
        work: null,
        after: {
          ranAt: null,
          revocable: false,
          heldUntil: null,
          undoUntil: null,
          failure: null,
        },
        deferredUntil: null,
        revision: 0,
        createdAt: at,
        updatedAt: at,
      });
      if (value.assignmentId) {
        const a = this.store.get("assignment", value.assignmentId);
        if (a.status !== "closed" && a.status !== "paused")
          this.updateAssignment(
            a,
            { status: "needs-user" },
            "needs-user",
            value.memberId,
          );
      }
      this.changed();
      return ask;
    });
  }
  /**
   * One-time backfill from before every ask had a chat: waiting asks without
   * one move to their member's home, so they show in its strip. Idempotent;
   * it stays due until no waiting ask is left without a chat it can take.
   */
  attachAskThreads() {
    if (!this.enabled() || this.store.setting("migrated:askThreads", false))
      return 0;
    return this.store.transaction(() => {
      const homes = new Map(
        this.store.list("member").map((m) => [m.id, m.homeThreadId]),
      );
      let attached = 0,
        left = 0;
      for (const ask of waitingAsks(this.store.list("ask"), this.at())) {
        if (ask.threadId) continue;
        const home = homes.get(ask.memberId);
        // A confirm the owner has open keeps its revision; it's attached next time.
        if (!home || ask.state === "confirming") left++;
        else {
          this.putAsk(ask, { threadId: home });
          attached++;
        }
      }
      if (!left) this.store.saveSetting("migrated:askThreads", true);
      return attached;
    });
  }
  /**
   * One-time relabel of answers stored as "unverified tap". In every version
   * of this plugin, only the answerAsk and requestMerge UI handlers recorded
   * that value (team_answer_card recorded "typed reply"), so one with a
   * surface the app sends came through a UI handler: it's an "owner tap".
   * One with a surface no app sends ("tool", "cli") isn't provably from the
   * app and stays. Labels only: a grant still needs its consent record, and
   * one without gets the "Confirm again in bb" step. The revision is kept, so
   * a confirm the owner has open still works.
   */
  relabelOlderTaps() {
    if (!this.enabled() || this.store.setting("migrated:tapProvenance", false))
      return 0;
    return this.store.transaction(() => {
      let relabelled = 0;
      for (const ask of this.store.list("ask")) {
        const answer = ask.answer;
        if (
          answer?.provenance !== "unverified tap" ||
          !UI_SURFACES.includes(answer.surface)
        )
          continue;
        this.store.put(
          "ask",
          { ...ask, answer: { ...answer, provenance: "owner tap" } },
          ask.revision,
        );
        relabelled++;
      }
      this.store.saveSetting("migrated:tapProvenance", true);
      if (relabelled) this.changed();
      return relabelled;
    });
  }
  putAsk(ask: Ask, patch: Partial<Ask>) {
    // Facts shown on a confirm belong to that confirm: a new one reads them again.
    if (patch.state === "open" || (patch.state === "confirming" && ask.state !== "confirming"))
      patch = { work: null, ...patch };
    const next = this.store.put(
      "ask",
      { ...ask, ...patch, revision: ask.revision + 1, updatedAt: this.at() },
      ask.revision,
    );
    this.store
      .db()
      .prepare("DELETE FROM team_confirm_tokens WHERE ask_id=?")
      .run(ask.id);
    this.changed();
    return next;
  }
  stale(a: Ask, revision: number) {
    // A retired ask says why it no longer needs the owner; nothing can answer it again.
    if (a.state === "retired") return closedAskText(a);
    if (a.revision !== revision || a.state !== "open")
      return a.answer && a.state === "answered"
        ? `Already answered ${teamTime(a.answer.at)} in ${answerSurface(a.answer.surface)}: ${optionLabel(a.options.find((o) => o.id === a.answer!.option) ?? { label: "Answered" })}`
        : "This ask changed; check it again";
    return null;
  }
  /**
   * Record an answer. `origin` is the owner's consent, minted by the UI RPC
   * handler for exactly this ask, revision and option (src/owner-consent.ts),
   * or "typed reply" from team_answer_card. There's no default: a caller
   * without the owner's consent can only record a typed reply.
   */
  answer(input: AnswerInput, origin: OwnerConsent | "typed reply") {
    this.requireEnabled();
    this.expireConfirmations();
    const owner = origin !== "typed reply";
    if (owner)
      assertOwnerConsent(origin, {
        kind: "ask",
        askId: input.askId,
        revision: input.revision,
        option: input.option,
      });
    return this.store.transaction(() => {
      const a = this.store.get("ask", input.askId);
      const stale = this.stale(a, input.revision);
      if (stale) return { ask: a, message: stale };
      if (input.option === "defer")
        return {
          ask: this.putAsk(a, {
            deferredUntil: new Date(
              this.now().getTime() + 86400000,
            ).toISOString(),
          }),
          message: "Not now",
        };
      const option = a.options.find((o) => o.id === input.option);
      if (!option) throw new Error("Choose one of this ask's options");
      if (option.id === "free-text" && !input.text.trim())
        throw new Error("Write an answer first");
      if (option.action === "defer")
        return {
          ask: this.putAsk(a, {
            deferredUntil: new Date(
              this.now().getTime() + 86400000,
            ).toISOString(),
          }),
          message: "Not now",
        };
      // A tap that takes effect at once: only one the owner's composer message proved (src/team/gestures.ts).
      // A Review ask's Merge goes on to Harbormaster's Merge form, which confirms it (src/merge.ts).
      if (owner && option.tier !== "confirm" && !isMergeAsk(a))
        assertOwnerGesture(origin, { kind: "ask", askId: input.askId, revision: input.revision, option: input.option });
      const answer = {
        option: option.id,
        text: input.text,
        at: this.at(),
        surface: input.surface,
        provenance: owner ? ("owner tap" as const) : ("typed reply" as const),
        consent: owner ? origin : null,
      };
      // A typed reply is the owner's words relayed by an agent: it never makes
      // a grant by itself. Anything that would, waits for the owner's confirm.
      if (
        option.tier === "confirm" ||
        (!owner && a.scope && option.action === "answer")
      )
        return {
          ask: this.putAsk(a, { state: "confirming", answer }),
          message: "Waiting for the user's confirm",
        };
      return {
        ask: this.apply(a, answer),
        message: a.verb === "Do" ? "Checking the effect" : "Answered",
      };
    });
  }
  /**
   * Clear all's answer for one Cleanup card (src/team/cleanup.ts): the
   * owner's tap on the group's one confirm, for exactly this ask, revision
   * and option (its "Let it go"), so it answers at once with that consent.
   * Only an adopted Harbormaster decision with no scope: it never makes or
   * uses a grant. A card that changed since the confirm is refused.
   */
  answerCleared(askId: string, revision: number, option: string, consent: OwnerConsent): Ask {
    this.requireEnabled();
    assertOwnerGesture(consent, { kind: "ask", askId, revision, option });
    return this.store.transaction(() => {
      const a = this.store.get("ask", askId);
      const stale = this.stale(a, revision);
      if (stale) throw new Error(stale);
      if (!a.legacyDecisionId || a.scope || a.after.heldUntil) throw new Error("Clear all only answers Harbormaster's own Cleanup cards");
      if (!a.options.some((o) => o.id === option)) throw new Error("Choose one of this ask's options");
      return this.apply(a, { option, text: "", at: this.at(), surface: "tray", provenance: "owner tap", consent });
    });
  }
  /**
   * Clear all let go of this card's task (src/team/cleanup.ts): its answer
   * ran, as Harbormaster itself saw (closeTask returned), so the receipt
   * says so. Only the answer Clear all recorded, with this consent.
   */
  clearedRan(askId: string, consentId: string): Ask {
    return this.store.transaction(() => {
      const a = this.store.get("ask", askId);
      if (!["answered", "verifying"].includes(a.state) || a.answer?.consent?.id !== consentId || a.after.ranAt) return a;
      this.store.event(a.id, "effect-reported", "Harbormaster", this.at(), { evidence: "Clear all closed its task" });
      return this.putAsk(a, { state: "answered", after: { ...a.after, ranAt: this.at(), ranBy: "harbormaster" } });
    });
  }
  /**
   * A Clear all answer whose task couldn't be let go after all: the card is
   * open again, unanswered, as Cancel leaves a confirm. Only the answer Clear
   * all recorded, at the revision it recorded it; anything newer stays.
   */
  reopenCleared(askId: string, revision: number): Ask {
    const a = this.store.get("ask", askId);
    if (a.revision !== revision || a.state !== "answered") return a;
    return this.putAsk(a, { state: "open", answer: null });
  }
  /**
   * The owner's answer said in the chief's chat (team_owner_approve,
   * docs/team/SPEC.md §5.13): their own message named this ask and this
   * option, so it is both the tap and the confirm. `consent` is the record
   * minted from that message for exactly this ask, revision and option. An
   * ask already waiting for its confirm in bb takes the same option only. A
   * ship ask's approval never becomes a grant here: it ships through the
   * owner's approvals, bound to reviewed heads (answerFromApprovals).
   */
  answerFromChief(
    input: { askId: string; revision: number; option: string },
    consent: OwnerConsent,
  ) {
    this.requireEnabled();
    this.expireConfirmations();
    assertOwnerConsent(consent, { kind: "ask", askId: input.askId, revision: input.revision, option: input.option });
    if (!fromChiefChat(consent)) throw new Error(NOT_OWNER);
    return this.store.transaction(() => {
      const a = this.store.get("ask", input.askId);
      // Only a pull request's Review ask: a ship ask may name its task too.
      if (isMergeAsk(a))
        throw new Error("A pull request's Review ask merges through Harbormaster's Merge: the chief merges it when the owner names the task (\"Ship <task id>\")");
      if (a.revision !== input.revision || !["open", "confirming"].includes(a.state))
        return { ask: a, message: this.stale(a, input.revision) ?? "This ask changed; check it again" };
      const option = a.options.find((o) => o.id === input.option);
      if (!option) throw new Error("Choose one of this ask's options");
      if (a.scope?.actionClass === "ship" && option.action === "answer")
        throw new Error("A ship ask approved in the chief's chat ships through the owner's approvals, each bound to its reviewed head");
      if (a.state === "confirming" && a.answer?.option !== option.id)
        throw new Error("This ask is waiting for the owner's confirm of another option in bb");
      // The message answers this ask once, in this transaction: after a Cancel in
      // the tray (which reopens it), only new words of the owner's answer it again.
      this.recordApproval(consent, false, 0, "used");
      if (option.action === "defer")
        return {
          ask: this.putAsk(a, { state: "open", answer: null, deferredUntil: new Date(this.now().getTime() + 86400000).toISOString() }),
          message: "Not now",
        };
      const answer = { option: option.id, text: "", at: this.at(), surface: "chief-chat", provenance: "owner words" as const, consent };
      this.store.event(a.id, "answered-in-chief-chat", "user", this.at(), { consent: consent.id, words: consent.words });
      return {
        ask: this.apply(a, answer),
        message: a.verb === "Do" ? "Checking the effect" : "Answered",
      };
    });
  }
  /**
   * A ship ask the owner approved in the chief's chat: named there ("Approve
   * k_…"), or raised by a lead for work the owner already approved there (the
   * same tasks, at the heads those approvals are bound to, which the caller
   * checked). Answered with no new tap. It makes no grant: boat_ship accepts
   * the approvals themselves, which bind each ship to its reviewed head.
   */
  answerFromApprovals(askId: string, approvals: OwnerApproval[], optionId?: string) {
    this.requireEnabled();
    return this.store.transaction(() => {
      const a = this.store.get("ask", askId);
      // The option the owner named, or the ask's only one that answers it.
      const answering = a.options.filter((o) => o.action === "answer");
      const option = optionId ? answering.find((o) => o.id === optionId) : answering.length === 1 ? answering[0] : undefined;
      if (!["open", "confirming"].includes(a.state) || !option || approvals.length === 0) return a;
      if (a.state === "confirming" && a.answer?.option !== option.id) return a;
      this.store.event(a.id, "approved-in-chief-chat", "Harbormaster", this.at(), { approvals: approvals.map((p) => p.id) });
      const answer = { option: option.id, text: "", at: this.at(), surface: "chief-chat", provenance: "owner words" as const, consent: approvals[0]!.consent };
      const next = this.putAsk(a, { state: "answered", answer });
      this.resumeAssignment(a, next, option, answer);
      return next;
    });
  }
  /**
   * Keep an approval the owner said in the chief's chat (team_owner_approve
   * only). `consent` must be the record just minted from their message; an
   * older live approval for the same task and action gives way to it.
   */
  recordApproval(consent: OwnerConsent, batch: boolean, ttlMs: number, status: "active" | "used" = "active"): OwnerApproval {
    this.requireEnabled();
    assertOwnerConsent(consent, consent.subject);
    if (!fromChiefChat(consent)) throw new Error(NOT_OWNER);
    return this.store.transaction(() => {
      const at = this.at();
      const subject = consent.subject;
      // The chief acts on the owner's words only while it's active.
      const paused = this.actorProblem();
      if (paused) throw new Error(paused[0]!.toUpperCase() + paused.slice(1));
      // Each message of the owner's approves each item once, whatever became of
      // it since: used, replaced, refused, or cancelled in the tray. Only new
      // words approve it again.
      if (this.messageUsed(consent.words!, approvalItem(subject)))
        throw new Error("That message of the owner's already approved this once; only a new message of theirs approves it again");
      if ("taskId" in subject)
        for (const old of this.store.list("approval"))
          if (old.status === "active" && old.consent.subject.kind === subject.kind && "taskId" in old.consent.subject && old.consent.subject.taskId === subject.taskId)
            this.store.put("approval", { ...old, status: "void", outcome: "A newer approval replaced it", revision: old.revision + 1, updatedAt: at }, old.revision);
      const approval = this.store.put("approval", {
        id: consent.id,
        consent,
        batch,
        status,
        expiresAt: new Date(this.now().getTime() + ttlMs).toISOString(),
        usedAt: status === "used" ? at : null,
        outcome: null,
        revision: 0,
        createdAt: at,
        updatedAt: at,
      });
      this.store.event(approval.id, "approved-in-chief-chat", "user", at, { subject, words: consent.words, batch });
      this.changed();
      return approval;
    });
  }
  /**
   * Has this message of the owner's (its chat and bb's id for it) already
   * approved this item (approvalItem), in any approval kept since?
   */
  messageUsed(words: { threadId: string; messageId: string }, item: string | null): boolean {
    if (item === null) return false;
    return this.store
      .list("approval")
      .some((old) => old.consent.words?.threadId === words.threadId && old.consent.words?.messageId === words.messageId && approvalItem(old.consent.subject) === item);
  }
  /** The live approval said in the chief's chat for this task and action, if any (newest first). */
  liveApproval(kind: "ship" | "merge", taskId: string): OwnerApproval | null {
    if (!this.enabled()) return null;
    const now = this.now().getTime();
    return (
      this.store
        .list("approval")
        .filter((p) => p.status === "active" && Date.parse(p.expiresAt) > now && p.consent.subject.kind === kind && "taskId" in p.consent.subject && p.consent.subject.taskId === taskId)
        .at(-1) ?? null
    );
  }
  /**
   * Why the chief, and the member acting on its words (the chief itself, or
   * the task's lead), can't act on an approval now, or null: either paused
   * (Pause and revoke included), archived or gone. Each of those retires
   * every unused approval as it happens (saveMember); this reads it again.
   */
  actorProblem(actorId?: string | null): string | null {
    const chief = this.chief();
    if (!chief || memberStopped(chief)) return "the chief is paused or its home chat is gone, so the owner's words in its chat approve nothing now";
    if (actorId) {
      const actor = this.store.list("member").find((m) => m.id === actorId);
      if (!actor || memberStopped(actor)) return "the member acting on the owner's approval is paused or not on the team";
    }
    return null;
  }
  /** Why this approval can't be used now, or null: Team, the record, and who acts on it, as they are now. */
  approvalProblem(id: string, actorId?: string | null): string | null {
    if (!this.enabled()) return "Team is off";
    const p = this.store.list("approval").find((x) => x.id === id);
    if (!p) return "the owner's approval is gone";
    if (p.status === "used") return "the owner's approval in the chief's chat was already used";
    if (p.status !== "active") return `the owner's approval in the chief's chat no longer holds: ${p.outcome ?? "it was replaced"}`;
    if (!(Date.parse(p.expiresAt) > this.now().getTime())) return "the owner's approval in the chief's chat expired";
    const stopped = this.store.stoppedSince(Date.parse(p.consent.words?.writtenAt ?? "") || 0);
    if (stopped) return `the owner's approval in the chief's chat no longer holds: ${stopped} after they wrote it`;
    return this.actorProblem(actorId);
  }
  /**
   * Spend an approval once: the last word right before its push or merge,
   * with nothing awaited between it and the action. It checks everything
   * again in this one transaction (Team on, the record's status and expiry,
   * the chief and the acting member not paused) and throws if any changed.
   */
  spendApproval(id: string, actorId?: string | null): OwnerApproval {
    this.requireEnabled();
    return this.store.transaction(() => {
      const problem = this.approvalProblem(id, actorId);
      if (problem) throw new Error(problem[0]!.toUpperCase() + problem.slice(1));
      const p = this.store.get("approval", id);
      const at = this.at();
      this.store.event(p.id, "approval-used", "Harbormaster", at, {});
      return this.store.put("approval", { ...p, status: "used", usedAt: at, revision: p.revision + 1, updatedAt: at }, p.revision);
    });
  }
  /**
   * A new message from the owner in the chief's chat: fresh words decide, so
   * every approval from earlier words that's still unused goes for good.
   * Returns how many.
   */
  voidUnusedApprovals(reason: string): number {
    // Whether or not Team is on: retiring only ever narrows.
    const retired = this.store.retireApprovals(reason, this.at());
    if (retired) this.changed();
    return retired;
  }
  /** Retire an unused approval for good (the owner's words stopped counting before it was used), whether or not Team is on. */
  voidApproval(id: string, reason: string) {
    this.store.transaction(() => {
      const p = this.store.list("approval").find((x) => x.id === id);
      if (p?.status === "active") {
        this.store.event(p.id, "approval-void", "Harbormaster", this.at(), { reason });
        this.store.put("approval", { ...p, status: "void", outcome: reason.slice(0, 600), revision: p.revision + 1, updatedAt: this.at() }, p.revision);
      }
    });
    this.changed();
  }
  /** Note what became of an approval (shipped, refused, failed). */
  settleApproval(id: string, outcome: string) {
    if (!this.enabled()) return;
    this.store.transaction(() => {
      const p = this.store.list("approval").find((x) => x.id === id);
      if (p) this.store.put("approval", { ...p, outcome: outcome.slice(0, 600), revision: p.revision + 1, updatedAt: this.at() }, p.revision);
    });
    this.changed();
  }
  openConfirm(askId: string, revision: number) {
    this.requireEnabled();
    this.expireConfirmations();
    return this.store.transaction(() => {
      const ask = this.store.get("ask", askId);
      if (ask.state !== "confirming" || ask.revision !== revision)
        throw new Error("This ask changed; review it again");
      if (isMergeAsk(ask)) throw new Error("Open Harbormaster’s merge confirmation in the task chat");
      const token = id("ct_"),
        expiresAt = new Date(Date.parse(ask.updatedAt) + 120000).toISOString();
      this.store
        .db()
        .prepare("INSERT INTO team_confirm_tokens VALUES(?,?,?,?)")
        .run(askId, revision, hash(token), expiresAt);
      return { ask, confirmToken: token, expiresAt };
    });
  }
  /** The owner's confirm: the token from openConfirm, and the confirm tap's own consent. */
  confirm(
    askId: string,
    revision: number,
    token: string,
    consent: OwnerConsent,
  ) {
    this.requireEnabled();
    return this.store.transaction(() => {
      const a = this.store.get("ask", askId);
      if (isMergeAsk(a)) throw new Error("Open Harbormaster’s merge confirmation in the task chat");
      // Only a tap the owner's composer message proved (src/team/gestures.ts): never an RPC call alone.
      assertOwnerGesture(consent, {
        kind: "ask",
        askId,
        revision,
        option: a.answer?.option ?? "",
      });
      const row = this.store
        .db()
        .prepare("SELECT * FROM team_confirm_tokens WHERE ask_id=? AND hash=?")
        .get(askId, hash(token)) as
        | { hash: string; revision: number; expires_at: string }
        | undefined;
      if (
        !row ||
        row.hash !== hash(token) ||
        row.revision !== revision ||
        a.revision !== revision ||
        a.state !== "confirming" ||
        row.expires_at <= this.at()
      )
        throw new Error(
          "This confirmation timed out or changed. Review it again",
        );
      // Consume and apply in the same transaction. No tool exposes this token.
      this.store
        .db()
        .prepare("DELETE FROM team_confirm_tokens WHERE ask_id=?")
        .run(askId);
      return this.apply(a, { ...a.answer!, at: this.at(), consent });
    });
  }
  /**
   * The one step for an older approval whose grant has no consent record:
   * revoke that grant and open the usual confirm again for the same answer.
   */
  reconfirm(askId: string, revision: number, consent: OwnerConsent) {
    this.requireEnabled();
    return this.store.transaction(() => {
      const a = this.store.get("ask", askId);
      assertOwnerConsent(consent, {
        kind: "ask",
        askId,
        revision,
        option: a.answer?.option ?? "",
      });
      const old = this.store
        .list("grant")
        .filter(
          (g) => g.askId === a.id && g.status === "active" && !grantConsented(g),
        );
      if (
        a.revision !== revision ||
        !a.scope ||
        !a.answer ||
        !["answered", "verifying"].includes(a.state) ||
        old.length === 0
      )
        throw new Error("This ask changed; check it again");
      const at = this.at();
      for (const g of old)
        this.store.put(
          "grant",
          { ...g, status: "revoked", usesLeft: 0, revision: g.revision + 1, updatedAt: at },
          g.revision,
        );
      this.store.event(a.id, "reconfirm", "user", at, {
        grants: old.map((g) => g.id),
      });
      return this.putAsk(a, {
        state: "confirming",
        answer: { ...a.answer, at, provenance: "owner tap", consent },
      });
    });
  }
  /** Called only by the shared merge controller after its matching explicit choice. */
  /**
   * The owner chose Merge in Harbormaster's form. `consent` is that form's
   * record, minted by the Merge UI handler for this task's request.
   */
  /** `requestId` is the merge form's own request, which the consent must name. */
  acceptMergeConfirmation(askId: string, revision: number, requestId: string, consent: OwnerConsent) {
    this.requireEnabled();
    return this.store.transaction(() => {
      const ask = this.store.get("ask", askId);
      if (!isMergeAsk(ask) || ask.state !== "confirming" || ask.revision !== revision || ask.answer?.option !== "merge")
        throw new Error("This ask changed; review the merge again");
      assertOwnerConsent(consent, { kind: "task", taskId: ask.taskId, action: "merge", requestId });
      return this.apply(ask, { ...ask.answer, at: this.at(), consent });
    });
  }
  /**
   * The chief's recommendation on an open ask whose asker recommended
   * nothing (team_recommend): the card shows it in place of the asker's. Only
   * while it's open, so a confirm in progress keeps its token.
   */
  recommend(askId: string, chiefId: string, option: string, because: string) {
    this.requireEnabled();
    const chief = this.chief();
    if (!chief || chief.id !== chiefId)
      throw new Error("Only the chief records a recommendation on someone else's ask");
    const a = this.store.get("ask", askId);
    if (a.state !== "open")
      throw new Error("This ask isn't open any more, so a recommendation can't change it");
    const picked = a.options.find((o) => o.id === option || o.label === option || optionLabel(o) === option);
    if (!picked)
      throw new Error(`Name one of this ask's options: ${a.options.map((o) => `${o.id} (${optionLabel(o)})`).join(", ")}`);
    const asker = a.options.find((o) => o.recommended);
    if (asker)
      throw new Error(`Its asker already recommends ${optionLabel(asker)}; the card shows that`);
    const reason = becauseText(because).slice(0, 160);
    if (!reason) throw new Error("Say why, as the words after \"because\"");
    return this.putAsk(a, {
      chiefRecommends: { option: picked.id, because: reason, memberId: chief.id, at: this.at() },
    });
  }
  /** The plugin-read ship facts for the open confirm (src/team/consent.ts readShipWork). */
  recordWork(askId: string, revision: number, work: ShipWork[]) {
    this.requireEnabled();
    const a = this.store.get("ask", askId);
    if (a.revision !== revision || a.state !== "confirming")
      throw new Error("This ask changed; check it again");
    return this.putAsk(a, { work });
  }
  /**
   * Retire an ask that waits on the owner although what it asks about no
   * longer needs them (src/team/relevance.ts, src/team/stale-asks.ts): it
   * closes as `retired`, with the plain reason its card shows. Only the
   * question goes. It presses no option, makes no grant and spends nothing:
   * a confirm that was open closes with it (putAsk drops its token), a grant of its
   * that is still active is revoked with its uses left, and its answer is
   * cleared, so it reads as never approved and can't be approved later. The
   * event keeps what the ask was, and `detail` why (the newer ask, the pull
   * request). Never during a ship's or merge's hold.
   */
  retire(askId: string, revision: number, reason: string, detail: Record<string, unknown> = {}) {
    this.requireEnabled();
    return this.store.transaction(() => {
      const a = this.store.get("ask", askId);
      if (
        a.revision !== revision ||
        a.after.heldUntil ||
        !["open", "confirming", "verifying", "answered"].includes(a.state)
      )
        throw new Error("This ask changed; check it again");
      const at = this.at();
      const grants = this.store
        .list("grant")
        .filter((g) => g.askId === a.id && g.status === "active");
      for (const g of grants)
        this.store.put(
          "grant",
          { ...g, status: "revoked", revision: g.revision + 1, updatedAt: at },
          g.revision,
        );
      this.store.event(a.id, "retired", "Harbormaster", at, {
        ...detail,
        reason,
        state: a.state,
        answer: a.answer,
        scope: a.scope,
        grants: grants.map((g) => g.id),
      });
      return this.putAsk(a, {
        state: "retired",
        closedReason: reason,
        answer: null,
        after: { ...a.after, revocable: false },
      });
    });
  }
  cancelConfirm(askId: string, revision: number) {
    this.requireEnabled();
    const a = this.store.get("ask", askId);
    if (a.revision !== revision || a.state !== "confirming")
      throw new Error("This ask changed; check it again");
    return this.putAsk(a, { state: "open", answer: null });
  }
  /**
   * How long a ship under a grant, or a merge from a Team ask, waits before it
   * runs, with Cancel in the tray and a push notice (the held-send hold).
   */
  get holdMs() {
    return effectHoldMs;
  }
  /**
   * Start the hold before a guarded ship or merge: after.heldUntil, the same
   * field a held send uses, so the tray shows the countdown and Cancel. One
   * at a time per ask.
   */
  holdEffect(askId: string, revision?: number): Ask {
    this.requireEnabled();
    return this.store.transaction(() => {
      const a = this.store.get("ask", askId);
      // A merge holds the exact ask its form approved; a change since then wins.
      if (revision !== undefined && a.revision !== revision) throw new Error("This ask changed; review it again");
      if (a.after.heldUntil)
        throw new Error("Another action under this approval is waiting out its hold; try again after it");
      const until = new Date(this.now().getTime() + this.holdMs).toISOString();
      this.store.event(a.id, "effect-held", "Harbormaster", this.at(), { until });
      return this.putAsk(a, { after: { ...a.after, heldUntil: until } });
    });
  }
  /** Whether the hold that started at `until` is still the ask's: not cancelled, not claimed. */
  holding(askId: string, until: string): boolean {
    return this.store.get("ask", askId).after.heldUntil === until;
  }
  /** End a hold without running (the caller stopped); a no-op if it's no longer this hold. */
  releaseHold(askId: string, until: string) {
    if (!this.enabled()) return;
    this.store.transaction(() => {
      const a = this.store.get("ask", askId);
      if (a.after.heldUntil === until)
        this.putAsk(a, { after: { ...a.after, heldUntil: null } });
    });
  }
  /** Ship and merge holds left from before a reload (a held send's hold outlives one by design). */
  endOrphanedHolds() {
    for (const a of this.store.list("ask"))
      if (a.after.heldUntil && (isMergeAsk(a) || a.scope?.actionClass === "ship")) {
        this.store.event(a.id, "hold-ended", "Harbormaster", this.at(), { heldUntil: a.after.heldUntil, reason: "the plugin restarted" });
        this.putAsk(a, { after: { ...a.after, heldUntil: null } });
      }
  }
  /** A merge's hold ran out uncancelled: clear it and go on. Throws if the owner cancelled it. */
  claimHold(askId: string, until: string): Ask {
    this.requireEnabled();
    return this.store.transaction(() => {
      const a = this.store.get("ask", askId);
      if (a.after.heldUntil !== until) throw new Error("The owner cancelled it in the tray");
      return this.putAsk(a, { after: { ...a.after, heldUntil: null } });
    });
  }
  /**
   * Cancel only while the held action has not claimed its approval: a send or
   * a ship before its grant's use, a merge before it starts.
   */
  cancelHeldSend(askId: string, revision: number) {
    this.requireEnabled();
    return this.store.transaction(() => {
      const a = this.store.get("ask", askId);
      const held = a.revision === revision && !!a.after.heldUntil;
      // A merge from a Team ask, waiting out its hold before it runs.
      if (held && isMergeAsk(a) && a.state === "confirming") {
        this.store.event(a.id, "merge-cancelled", "user", this.at(), { revision: a.revision });
        return this.putAsk(a, { state: "open", answer: null, after: { ...a.after, heldUntil: null } });
      }
      // A ship under a grant, before it spends the use: Cancel revokes the
      // grant and reopens the ask, as a held send's Cancel does.
      if (held && a.scope?.actionClass === "ship" && ["answered", "verifying"].includes(a.state)) {
        for (const g of this.store.list("grant").filter((g) => g.askId === a.id && g.status === "active"))
          this.store.put("grant", { ...g, status: "revoked", revision: g.revision + 1, updatedAt: this.at() }, g.revision);
        this.store.event(a.id, "ship-cancelled", "user", this.at(), { revision: a.revision, answer: a.answer, after: a.after, scope: a.scope });
        return this.putAsk(a, { state: "open", answer: null, after: { ...a.after, heldUntil: null, revocable: false } });
      }
      const grants = this.store.list("grant").filter((g) => g.askId === a.id);
      if (
        a.revision !== revision || a.state !== "answered" ||
        !a.after.heldUntil || a.after.ranAt ||
        !["external-send", "submit-personal"].includes(a.scope?.actionClass ?? "") ||
        !grants.some((g) => g.status === "active") ||
        grants.some((g) => g.usesLeft < g.uses && g.status !== "revoked")
      )
        throw new Error("This send has already started or changed; check it again");
      for (const g of grants.filter((g) => g.status === "active"))
        this.store.put("grant", {
          // Cancelling consumed no uses. Keep that distinction in the ledger.
          ...g, status: "revoked",
          revision: g.revision + 1, updatedAt: this.at(),
        }, g.revision);
      // Keep the original receipt and its provenance before reopening the ask.
      // The event, revocation and restoration commit or roll back together.
      this.store.event(a.id, "send-cancelled", "user", this.at(), {
        revision: a.revision,
        answer: a.answer,
        after: a.after,
        scope: a.scope,
      });
      const next = this.putAsk(a, {
        state: "open", answer: null,
        after: { ...a.after, heldUntil: null, ranAt: null, revocable: false },
      });
      if (a.assignmentId) {
        const work = this.store.get("assignment", a.assignmentId);
        if (work.status !== "closed")
          this.updateAssignment(work, { status: "needs-user" }, "send-cancelled", "user");
      }
      return next;
    });
  }
  expireConfirmations() {
    if (!this.enabled()) return;
    for (const a of this.store
      .list("ask")
      .filter((a) => a.state === "confirming")) {
      const row = this.store
        .db()
        .prepare("SELECT expires_at FROM team_confirm_tokens WHERE ask_id=?")
        .get(a.id) as { expires_at: string } | undefined;
      if (
        (row?.expires_at ??
          new Date(Date.parse(a.updatedAt) + (isMergeAsk(a) ? 10 * 60000 : 120000)).toISOString()) <= this.at()
      )
        this.putAsk(a, { state: "open", answer: null });
    }
  }
  private apply(a: Ask, answer: NonNullable<Ask["answer"]>): Ask {
    const option = a.options.find((o) => o.id === answer.option)!;
    const allowed = option.action === "answer";
    if (a.scope && allowed) {
      if (!answer.consent) throw new Error(NOT_OWNER);
      if (a.scope.expiresAt <= this.at())
        throw new Error(
          "This approval scope expired. Ask again with a fresh scope",
        );
      const at = this.at();
      const held = ["external-send", "submit-personal"].includes(
        a.scope.actionClass,
      )
        ? new Date(this.now().getTime() + 30000).toISOString()
        : null;
      this.store.put("grant", {
        ...a.scope,
        id: id("g_"),
        askId: a.id,
        status: "active",
        usesLeft: a.scope.uses,
        notBefore: held ?? at,
        consent: answer.consent,
        work: a.work,
        revision: 0,
        createdAt: at,
        updatedAt: at,
      });
      a = { ...a, after: { ...a.after, revocable: true, heldUntil: held } };
    }
    if (option.action === "extend-budget" && a.assignmentId) {
      const root = this.store.get("assignment", a.assignmentId);
      this.updateAssignment(
        root,
        { treeTurnLimit: root.treeTurnLimit + 120 },
        "budget-set",
        "user",
      );
      for (const work of this.store
        .list("assignment")
        .filter((w) => w.rootId === root.id && w.status === "paused"))
        this.updateAssignment(
          work,
          { status: "delivered" },
          "continued",
          "user",
        );
    }
    const next = this.putAsk(a, {
      state: a.verb === "Do" && allowed ? "verifying" : "answered",
      answer,
    });
    // A grant with no assignment to resume still wakes its member, so the
    // guarded action can run. The relay is labelled; only the grant counts.
    if (a.scope && allowed && !a.assignmentId) {
      const home = this.store.get("member", a.memberId).homeThreadId;
      if (home) this.queueDecisionAnswer(next, home);
    }
    this.resumeAssignment(a, next, option, answer);
    return next;
  }
  /** After an answer: the ask's assignment resumes (or waits on its other asks), and its member hears the answer. */
  private resumeAssignment(a: Ask, next: Ask, option: Ask["options"][number], answer: NonNullable<Ask["answer"]>) {
    if (a.assignmentId && next.state === "answered") {
      const work = this.store.get("assignment", a.assignmentId);
      if (work.status !== "closed") {
        const cancel = option.action === "cancel";
        const otherAsks = waitingAsks(this.store.list("ask")).some(
          (k) => k.assignmentId === work.id,
        );
        const resumed = this.updateAssignment(
          work,
          {
            status: cancel ? "closed" : otherAsks ? "needs-user" : "delivered",
            outcome: cancel ? "cancelled" : null,
          },
          cancel ? "cancelled" : "answer",
          "user",
        );
        if (!cancel && !otherAsks && work.threadId)
          this.enqueue(
            resumed,
            "answer",
            work.threadId,
            `Answer to ${safe(a.title)}: ${safe(optionLabel(option))}. Provenance: ${answerSource(answer) ?? "an older tap in bb"}. Check team_board; risky actions still require team_grant_use.`,
          );
      }
    }
  }
  useGrant(
    grantId: string,
    memberId: string,
    actionClass: string,
    target: string,
  ) {
    this.requireEnabled();
    return this.store.transaction(() => {
      const g = this.store.get("grant", grantId);
      if (
        g.status !== "active" ||
        !g.usesLeft ||
        g.expiresAt <= this.at() ||
        g.notBefore > this.at() ||
        !g.members.includes(memberId) ||
        g.actionClass !== actionClass ||
        !g.targets.includes(target) ||
        this.store.get("member", memberId).status !== "active"
      )
        throw new Error("No active grant covers this action");
      // The same record the ship guard reads: the owner's confirm in bb.
      if (!grantConsented(g))
        throw new Error(
          "The owner hasn't confirmed this grant in bb. Their ask shows \"Confirm again in bb\"; wait for it",
        );
      const next = this.store.put(
        "grant",
        {
          ...g,
          usesLeft: g.usesLeft - 1,
          status: g.usesLeft === 1 ? "used" : "active",
          revision: g.revision + 1,
          updatedAt: this.at(),
        },
        g.revision,
      );
      // This transaction is the send claim. Cancel and a claim cannot both win,
      // including when the hold elapsed while the plugin was stopped.
      const ask = this.store.get("ask", g.askId);
      if (ask.after.heldUntil)
        this.putAsk(ask, { after: { ...ask.after, heldUntil: null } });
      this.store.event(g.askId, "grant-used", memberId, this.at(), {
        target,
        actionClass,
      });
      this.changed();
      return next;
    });
  }
  effectRan(askId: string, memberId: string, evidence: string) {
    this.requireEnabled();
    return this.store.transaction(() => {
      const a = this.store.get("ask", askId);
      if (isMergeAsk(a)) throw new Error("Harbormaster verifies the merge outcome");
      if (a.memberId !== memberId || !evidence.trim())
        throw new Error("Effect evidence and the asking member are required");
      if (
        a.scope &&
        !this.store
          .list("grant")
          .some((g) => g.askId === a.id && g.usesLeft < g.uses)
      )
        throw new Error("Consume the scoped grant before reporting an effect");
      if (!["answered", "verifying"].includes(a.state))
        throw new Error("This ask has no applied answer");
      // Retrying an effect report must preserve the original receipt time.
      if (a.after.ranAt) return a;
      this.store.event(a.id, "effect-reported", memberId, this.at(), {
        evidence,
      });
      return this.putAsk(a, {
        state: "answered",
        after: { ...a.after, ranAt: this.at() },
      });
    });
  }
  /**
   * The guarded action failed after it spent its grant's use (a push that
   * stopped on a conflict, say). The use stays spent; the ask records why, so
   * the owner sees it, and Today lists it under Problems.
   */
  effectFailed(askId: string, memberId: string, reason: string) {
    this.requireEnabled();
    return this.store.transaction(() => {
      const a = this.store.get("ask", askId);
      if (a.memberId !== memberId || !reason.trim()) throw new Error("A failure needs its reason and the asking member");
      if (!a.scope || !this.store.list("grant").some((g) => g.askId === a.id && g.usesLeft < g.uses))
        throw new Error("Only an action that spent its grant's use can fail after it");
      const at = this.at();
      this.store.event(a.id, "effect-failed", memberId, at, { reason });
      this.incident(`${a.title}: it failed after using the approval. ${reason}`.slice(0, 500), a.assignmentId);
      return this.putAsk(a, { after: { ...a.after, failure: { at, reason } } });
    });
  }
  revoke(askId: string) {
    this.requireEnabled();
    this.store.transaction(() => {
      const a = this.store.get("ask", askId),
        at = this.at();
      for (const g of this.store
        .list("grant")
        .filter((g) => g.askId === a.id && g.status === "active"))
        this.store.put(
          "grant",
          {
            ...g,
            status: "revoked",
            usesLeft: 0,
            revision: g.revision + 1,
            updatedAt: at,
          },
          g.revision,
        );
      const root = a.assignmentId
        ? this.store.get("assignment", a.assignmentId).rootId
        : null;
      for (const work of this.store
        .list("assignment")
        .filter(
          (w) =>
            w.status !== "closed" &&
            w.assignee === a.memberId &&
            (!root || w.rootId === root),
        ))
        this.updateAssignment(work, { status: "waiting" }, "disputed", "user");
      this.saveMember(this.store.get("member", a.memberId), {
        status: "paused",
      });
      this.incident(`Disputed answer: ${a.title}`, a.assignmentId);
      this.putAsk(a, {
        after: { ...a.after, revocable: false, heldUntil: null },
      });
    });
    this.changed();
  }
  sweep() {
    if (!this.enabled()) return;
    this.store.transaction(() => {
      for (const a of this.store
        .list("assignment")
        .filter((a) => a.status !== "closed" && !a.id.startsWith("a_native"))) {
        if (a.deadline <= this.at() || a.turns > a.maxTurns) {
          this.updateAssignment(
            a,
            { status: "closed", outcome: "expired" },
            "expired",
            "team",
          );
          this.incident("Work reached its budget or deadline", a.id);
          const recipient =
            a.requester === "user"
              ? this.chief()
              : this.store.get("member", a.requester);
          if (recipient?.homeThreadId)
            this.enqueue(
              a,
              "result",
              recipient.homeThreadId,
              `${safe(a.title)} expired without a result. Check team_board and decide what to do next.`,
            );
        } else if (
          a.status === "waiting" &&
          a.waitUntil &&
          a.waitUntil <= this.at()
        ) {
          const next = this.updateAssignment(
            a,
            { status: "delivered", waitUntil: null },
            "continued",
            "team",
          );
          if (a.threadId)
            this.enqueue(
              next,
              "continue",
              a.threadId,
              "Your declared wait ended. Check the event and continue, or report blocked with evidence.",
            );
        }
      }
      const all = this.store.list("assignment");
      for (const root of all.filter(
        (a) =>
          a.id === a.rootId &&
          a.status !== "closed" &&
          !a.id.startsWith("a_native"),
      )) {
        const tree = all.filter((a) => a.rootId === root.id);
        if (tree.reduce((n, a) => n + a.turns, 0) < root.treeTurnLimit)
          continue;
        if (
          this.store
            .list("ask")
            .some(
              (k) =>
                k.assignmentId === root.id &&
                k.options.some((o) => o.action === "extend-budget") &&
                ["open", "confirming"].includes(k.state),
            )
        )
          continue;
        for (const work of tree.filter((a) => a.status !== "closed"))
          this.updateAssignment(
            work,
            { status: "paused" },
            "budget-paused",
            "team",
          );
        this.createAsk({
          memberId: this.chief()!.id,
          assignmentId: root.id,
          verb: "Decide",
          title: "Keep going?",
          unblocks: "Continuing this tree of work",
          context: `The team used ${root.treeTurnLimit} turns on ${root.title}.`,
          options: [
            {
              id: "extend",
              label: "Continue",
              effect: "Add another 120 turns to this work tree",
              tier: "contained",
              action: "extend-budget",
              recommended: false,
            },
            {
              id: "cancel",
              label: "Cancel",
              effect: "Cancel the root assignment",
              tier: "contained",
              action: "cancel",
              recommended: false,
            },
          ],
          secondary: "Not now",
        });
      }
    });
  }
}
