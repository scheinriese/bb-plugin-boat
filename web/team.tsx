import {
  teamTime,
  teamDue,
  answerSurface,
  receiptKind,
  receiptState,
  closedAskText,
} from "../lib/team-copy";
import { mergeRpcContract } from "../contract-merge";
import { answerSource, needsReconfirm } from "../contract-consent.ts";
import { teamAvatars } from "./team-avatars";
import { Fragment, useCallback, useEffect, useId, useRef, useState, type ReactNode } from "react";
import {
  experimental_useRpcQuery,
  experimental_useRpcMutation,
  useBbNavigate,
  useComposer,
  useComposers,
  type ExperimentalBadge,
} from "@get-bb/plugin-sdk/app";
import {
  answerTakesEffect,
  isMergeAsk,
  optionLabel,
  teamRpcContract,
  type Ask,
  type Grant,
  type Member,
  type TeamState,
  type Assignment,
  type YourMoveItem,
  type GestureAction,
} from "../contract-team";
import {
  askerAvatar,
  askFullText,
  askMeta,
  askSurfaceRole,
  heldSeconds,
  isOverdue,
  isHeldSend,
  heldVerb,
  isSendAsk,
  isShipAsk,
  showsReceipt,
  receiptExpiresAt,
  nextLineText,
  sortAsks,
  stripModel,
  teamClock,
  trayModel,
  chiefOf,
  askRecommendation,
  confirmButtonLabel,
  primaryOptionId,
  recommendationText,
  rowRecommendationText,
  trayCountText,
  ageText,
  foldedSummary,
  trayFoldKey,
  trayCleanupKey,
  clearAllAsks,
  clearAllKept,
  clearAllQuestion,
  housekeepingAsks,
  trayFolded,
  yourMoveAction,
  yourMoveActionsBelow,
  yourMoveCount,
  yourMoveFullText,
  yourMoveMeta,
  yourMoveSections,
  yourMoveTooltip,
  recentlyRetired,
  type DesignedFace,
  type RetiredItem,
  type NextLine,
  type YourMoveAction,
  type YourMoveGroup,
} from "./team-asks-logic";
import { PANEL_PATH, taskSubPath } from "./format";
import { useDecisionAnswer, useMergeRequest, useShipRequest } from "./owner-actions";
import { useAutoShipUndo, useOpenDelivery } from "./auto-ship";
import { CheckProposalLines, checksApprovalText, checksNowText } from "./check-proposals";
import type { CheckProposalView } from "../contract-auto";
import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { showError } from "./ui";
import { toast } from "sonner";
import "./team.css";
import "./team-asks.css";
import { AskNoraEntry } from "./ask-nora";
export const useTeam = () =>
  experimental_useRpcQuery({
    contract: teamRpcContract,
    method: "teamState",
    input: null,
  });
/** The live Team asks, most urgent first (Ask Nora's list); housekeeping last when Your move marks it. */
export const openAsks = (asks: Ask[], state?: Pick<TeamState, "yourMove">) =>
  sortAsks(
    asks.filter((a) => ["open", "confirming", "verifying"].includes(a.state)),
    teamClock(),
    state ? housekeepingAsks(state) : undefined,
  );
const time = teamTime;
const due = teamDue;
/** "due 09:30" today, the day as well otherwise; "overdue" once it's past. */
function dueLabel(ask: Ask, now: number) {
  if (!ask.due) return null;
  if (isOverdue(ask, now)) return "overdue";
  const sameDay =
    new Date(ask.due).toDateString() === new Date(now).toDateString();
  return `due ${sameDay ? time(ask.due) : due(ask.due)}`;
}
export function useTeamBadge(): ExperimentalBadge | null {
  const { data } = useTeam();
  const count = data && !data.workbench ? yourMoveCount(data) : 0;
  return count
    ? { count, tone: "warning", label: `Team: ${count} need you` }
    : null;
}
/**
 * The asker's own face (HANDOFF §5): Nora's for the chief, the project box
 * for a lead, the designed face or initials for a member. Never someone
 * else's face; a neutral disc only when Team doesn't know the asker.
 */
export function TeamAvatar({
  name,
  member,
  fallback,
}: {
  /** The asker's display name; the face itself comes from the member record. */
  name: string;
  member?: Member;
  /**
   * The face for a surface addressed to a known role before Team has its
   * record, such as Ask Nora's composer. Never for an asker.
   */
  fallback?: DesignedFace;
}) {
  const avatar =
    !member && fallback
      ? ({ kind: "face", face: fallback } as const)
      : askerAvatar(member);
  if (avatar.kind === "face")
    return (
      <span className="team-avatar" data-face={avatar.face} aria-hidden="true">
        <img className="hidden dark:block" src={teamAvatars[avatar.face].dark} alt="" />
        <img className="dark:hidden" src={teamAvatars[avatar.face].light} alt="" />
      </span>
    );
  return (
    <span
      className="team-avatar team-avatar-initials"
      data-face={avatar.kind}
      style={avatar.kind === "initials" ? { backgroundColor: avatar.color } : undefined}
      aria-hidden="true"
    >
      {avatar.kind === "initials" ? avatar.initials : null}
    </span>
  );
}
/** Where a tap that carries consent can't be proven: no composer of Nora's chat on screen. */
export const OPEN_NORA = "Open Nora's chat to do this: a tap there is how Harbormaster knows it's you.";
/**
 * A tap that carries consent (an answer that takes effect at once, a
 * confirm, Clear all), proven as src/team/gestures.ts asks: a one-time
 * request, its words sent through Nora's chat's composer with the request's
 * id, and then the call with that id. The owner's own draft comes back
 * after. Without Nora's composer on screen, it does nothing and says where
 * to tap instead.
 */
export function useOwnerGesture() {
  const open = experimental_useRpcMutation({ contract: teamRpcContract, method: "openOwnerGesture" });
  const status = experimental_useRpcMutation({ contract: teamRpcContract, method: "ownerGestureState" });
  const composers = useComposers();
  const latest = useRef(composers);
  latest.current = composers;
  return useCallback(
    async (action: GestureAction): Promise<string> => {
      const opened = await open.mutate(action);
      const composer = latest.current.find((c) => c.scope.kind === "thread" && c.scope.threadId === opened.threadId);
      if (!composer) throw new Error(OPEN_NORA);
      const saved = composer.draft;
      composer.replace({ text: opened.text, mentions: [], attachments: [] });
      try {
        await composer.submit({ experimental_mode: "queue-if-active", experimental_data: { boatGesture: opened.requestId } });
      } finally {
        composer.replace({ text: saved.text, mentions: saved.mentions, attachments: saved.attachments });
      }
      // bb's dispatch hook saw the message as it was sent; wait for its word.
      for (let i = 0; i < 20; i++) {
        const { state } = await status.mutate({ requestId: opened.requestId });
        if (state === "proven") return opened.requestId;
        if (state === "gone") break;
        await new Promise((resolve) => setTimeout(resolve, 150));
      }
      throw new Error("This tap couldn't be checked, so nothing happened. Tap it again in Nora's chat.");
    },
    [open, status],
  );
}
type AskSurface = "today" | "tray" | "strip" | "board" | "confirm-view";
/** One ask's answer, confirm, cancel and revoke flow, shared by every surface. */
function useAskActions(ask: Ask, surface: AskSurface, full: boolean) {
  const prove = useOwnerGesture();
  const [proving, setProving] = useState(false);
  /** The tray's message first, for a tap that carries consent. */
  const proven = async (action: GestureAction) => {
    setProving(true);
    try {
      return await prove(action);
    } finally {
      setProving(false);
    }
  };
  const answer = experimental_useRpcMutation({
    contract: teamRpcContract,
    method: "answerAsk",
  });
  const revoke = experimental_useRpcMutation({
    contract: teamRpcContract,
    method: "revokeAsk",
  });
  const cancelSend = experimental_useRpcMutation({
    contract: teamRpcContract,
    method: "cancelHeldSend",
  });
  const cancel = experimental_useRpcMutation({
    contract: teamRpcContract,
    method: "cancelAskConfirm",
  });
  const open = experimental_useRpcMutation({
    contract: teamRpcContract,
    method: "openAskConfirm",
  });
  const confirm = experimental_useRpcMutation({
    contract: teamRpcContract,
    method: "confirmAsk",
  });
  const reconfirm = experimental_useRpcMutation({
    contract: teamRpcContract,
    method: "reconfirmAsk",
  });
  const [token, setToken] = useState<{
    confirmToken: string;
    expiresAt: string;
    revision: number;
  } | null>(null);
  const merge = experimental_useRpcMutation({ contract: mergeRpcContract, method: "requestMerge" });
  const [reply, setReply] = useState("");
  const [notice, setNotice] = useState("");
  // Why the open confirm couldn't get its token (a ship's commits couldn't be
  // read, say). The confirm shows it with Try again, so the card stays the
  // confirm the owner tapped into; a newer revision of the ask clears it.
  const [openError, setOpenError] = useState("");
  const [attempt, setAttempt] = useState(0);
  const navigate = useBbNavigate();
  useEffect(() => {
    setToken(null);
    setOpenError("");
    let current = true;
    // A Review ask confirms in the Merge form; every other confirm, a ship
    // ask's included (it may name its task too), opens its own here.
    if (ask.state === "confirming" && !isMergeAsk(ask))
      void open
        .mutate({ askId: ask.id, revision: ask.revision })
        .then((result) => {
          if (current) {
            setToken({ ...result, revision: ask.revision });
          }
        })
        .catch((error) => {
          if (current)
            setOpenError(
              error instanceof Error ? error.message : "Review this ask again",
            );
        });
    return () => {
      current = false;
    };
  }, [ask.id, ask.revision, ask.state, attempt]);
  const run = async (fn: () => Promise<unknown>) => {
    try {
      await fn();
    } catch (e) {
      setNotice(
        e instanceof Error ? e.message : "This ask changed; check it again",
      );
    }
  };
  const openMerge = (selected: Ask = ask) => run(async () => {
    if (!isMergeAsk(selected)) return;
    const result = await merge.mutate({ id: selected.taskId, from: surface === "strip" ? "chat" : "page",
      teamAsk: { id: selected.id, revision: selected.revision } });
    navigate.toThread(result.threadId);
  });
  async function choose(option: string) {
    await run(async () => {
      // An answer that takes effect at once is proven by the tray's message; one that waits for its confirm isn't yet.
      const gesture = answerTakesEffect(ask, option) ? await proven({ kind: "answerAsk", askId: ask.id, revision: ask.revision, option }) : undefined;
      const result = await answer.mutate({
        askId: ask.id,
        revision: ask.revision,
        option,
        text: reply,
        surface,
        ...(gesture ? { gesture } : {}),
      });
      // A ship confirm without its facts reads them again as it opens and
      // shows the outcome itself: no second copy of a failed read below it.
      setNotice(
        result.ask.state === "confirming" &&
          (isMergeAsk(result.ask) || (isShipAsk(result.ask) && !result.ask.work))
          ? ""
          : result.message,
      );
      const picked = ask.options.find((o) => o.id === option);
      // Route by the ask's kind: only a pull request's Review ask opens the
      // Merge form. A ship ask that names its task ships through its confirm.
      if (
        result.ask.state === "confirming" &&
        isMergeAsk(result.ask)
      ) {
        await openMerge(result.ask);
        return;
      }
      if (
        result.ask.state === "confirming" &&
        (picked?.effect.split("\n").length ?? 0) > 3 &&
        !full
      )
        navigate.toPluginPanel(PANEL_PATH, { subPath: `ask/${ask.id}` });
    });
  }
  const confirmNow = () =>
    run(async () => {
      if (!token) return;
      if (Date.parse(token.expiresAt) <= Date.now()) {
        setToken(null);
        setNotice("This confirmation timed out. Review it again");
        return;
      }
      const gesture = await proven({ kind: "confirmAsk", askId: ask.id, revision: ask.revision });
      await confirm.mutate({
        askId: ask.id,
        revision: ask.revision,
        confirmToken: token.confirmToken,
        gesture,
      });
      setToken(null);
    });
  return {
    token,
    openMerge,
    reply,
    setReply,
    notice,
    openError,
    retryOpen: () => setAttempt((n) => n + 1),
    choose,
    confirmNow,
    cancelNow: () =>
      run(() => cancel.mutate({ askId: ask.id, revision: ask.revision })),
    cancelSendNow: () =>
      run(() => cancelSend.mutate({ askId: ask.id, revision: ask.revision })),
    cancellingSend: cancelSend.isPending,
    revokeNow: () => run(() => revoke.mutate({ askId: ask.id })),
    // Opens the usual confirm again for the same answer (the ask turns confirming).
    reconfirmNow: () =>
      run(() => reconfirm.mutate({ askId: ask.id, revision: ask.revision })),
    reconfirming: reconfirm.isPending,
    answering: answer.isPending || merge.isPending || proving,
    confirming: open.isPending || confirm.isPending || proving,
  };
}
type AskActions = ReturnType<typeof useAskActions>;
/**
 * The answer buttons (HANDOFF §3.4): the recommended option is the one
 * primary button, with "Recommended: … because …" above the buttons (the
 * chief's recommendation when the asker gave none). Without one, the first
 * option of an Approve, Do or Review ask is the primary; Decide favours none.
 * Every label shows in full and wraps rather than being cut; a Confirm action
 * keeps its lock.
 */
function AskButtons({
  ask,
  members,
  stale,
  actions,
  small = false,
}: {
  ask: Ask;
  members: readonly Member[];
  /** Ship asks whose work changed since they were raised: no recommendation. */
  stale: readonly string[];
  actions: AskActions;
  small?: boolean;
}) {
  const rec = askRecommendation(ask, members, stale);
  const primary = primaryOptionId(ask, rec);
  return (
    <>
      {rec && !small && (
        <p className="team-recommends" data-chief={rec.chief ? "" : undefined}>
          {recommendationText(rec)}
        </p>
      )}
      {ask.options.some((o) => o.id === "free-text") && (
        <label className="team-free-text">
          Your answer
          <input
            aria-label="Your answer"
            value={actions.reply}
            maxLength={4000}
            onChange={(e) => actions.setReply(e.target.value)}
          />
        </label>
      )}
      <div className="team-actions" data-size={small ? "small" : undefined}>
        {ask.options.map((option) => (
          <Button
            key={option.id}
            size="sm"
            data-kind={option.id === primary ? "primary" : "secondary"}
            data-recommended={option.id === rec?.option.id ? "" : undefined}
            variant={option.id === primary ? "default" : "outline"}
            disabled={actions.answering}
            onClick={() => void actions.choose(option.id)}
          >
            {optionLabel(option)}
            {option.tier === "confirm" && (
              <Icon name="Lock" className="size-3" />
            )}
          </Button>
        ))}
        {!ask.options.some((o) => o.label === ask.secondary) && (
          <Button
            size="sm"
            data-kind="text"
            variant="ghost"
            disabled={actions.answering}
            onClick={() => void actions.choose("defer")}
          >
            Not now
          </Button>
        )}
      </div>
    </>
  );
}
function AskConfirm({ ask, member, actions }: { ask: Ask; member?: Member; actions: AskActions }) {
  // A confirm opens in place, maybe at the bottom of a tray that scrolls on a
  // phone: its buttons (or its one Try again) come into view.
  const buttons = useRef<HTMLDivElement>(null);
  const ready = !!actions.token;
  useEffect(() => {
    buttons.current?.scrollIntoView?.({ block: "nearest" });
  }, [actions.openError, ready]);
  if (isMergeAsk(ask)) return (
    <div className="team-confirm">
      <p>Review the merge in the task chat.</p>
      <div className="team-actions">
        <Button size="sm" data-kind="primary" disabled={actions.answering} onClick={() => void actions.openMerge()}>Open merge confirmation</Button>
      </div>
    </div>
  );
  const ship = ask.scope?.actionClass === "ship";
  return (
    <div className="team-confirm">
      <p className="whitespace-pre-wrap">
        {ask.options.find((o) => o.id === ask.answer?.option)?.effect}
      </p>
      {ship && (ask.work || !actions.openError) && <ShipFacts ask={ask} />}
      {actions.openError && (
        <p className="team-confirm-error" role="alert">
          {actions.openError}
        </p>
      )}
      {ask.scope && (
        <p className="text-xs text-muted-foreground">
          For {ask.scope.targets.join(", ")} · {ask.scope.uses} use
          {ask.scope.uses === 1 ? "" : "s"} · until {due(ask.scope.expiresAt)}
        </p>
      )}
      {actions.openError ? (
        // Harbormaster already tried to fix it (woke a stopped sandbox): one
        // button to try again, and a quiet way out.
        <div className="team-actions" ref={buttons}>
          <Button
            size="sm"
            data-kind="primary"
            disabled={actions.confirming}
            onClick={actions.retryOpen}
          >
            Try again
          </Button>
          <Button
            size="sm"
            data-kind="text"
            variant="ghost"
            onClick={() => void actions.cancelNow()}
          >
            Cancel
          </Button>
        </div>
      ) : (
        <div className="team-actions" ref={buttons}>
          <Button
            size="sm"
            data-kind="primary"
            disabled={!actions.token || actions.confirming || (ship && !ask.work)}
            onClick={() => void actions.confirmNow()}
          >
            {confirmButtonLabel(ask, member)}
          </Button>
          <Button
            size="sm"
            data-kind="secondary"
            variant="outline"
            onClick={() => void actions.cancelNow()}
          >
            Cancel
          </Button>
        </div>
      )}
    </div>
  );
}
/**
 * What a ship confirm covers, as the plugin read it (never the agent's text):
 * each task's title and base from Harbormaster and its head from the sandbox,
 * or, for a standing grant, the head its latest approving review recorded.
 */
function ShipFacts({ ask }: { ask: Ask }) {
  if (!ask.work)
    return (
      <p className="team-ship-facts">
        Reading the task's commits… If its sandbox is stopped, Harbormaster wakes it first; that can take a minute.
      </p>
    );
  const standing = ask.work.some((w) => w.source === "review");
  return (
    <div className="team-ship-facts">
      <ul>
        {ask.work.map((w) => {
          const commits = w.repos.reduce((sum, repo) => sum + repo.commits, 0);
          const heads = w.repos.map((repo) => repo.head.slice(0, 7)).join(", ");
          return (
            <li key={w.taskId}>
              <span className="team-ship-title">{w.title}</span>
              {" · "}
              {w.repos.length === 0
                ? `onto ${w.baseBranch} · no approving review yet`
                : `${commits} commit${commits === 1 ? "" : "s"} onto ${w.baseBranch} · ${w.source === "review" ? "reviewed head" : "head"} `}
              {w.repos.length > 0 && <code>{heads}</code>}
            </li>
          );
        })}
      </ul>
      <p>
        {standing
          ? "Each ship must match the head its latest approving review recorded."
          : "Ships exactly this head. A new commit needs a new ask."}
      </p>
    </div>
  );
}
/**
 * The one step for an older approval whose grant has no consent record from
 * bb's UI (docs/team/SPEC.md §5.11): confirm it again here.
 */
function Reconfirm({ actions }: { actions: AskActions }) {
  return (
    <div className="team-actions team-reconfirm">
      <Button
        size="sm"
        data-kind="primary"
        disabled={actions.reconfirming}
        onClick={() => void actions.reconfirmNow()}
      >
        Confirm again in bb
      </Button>
    </div>
  );
}
function CancelSend({ actions }: { actions: AskActions }) {
  return (
    <button
      type="button"
      className="team-link team-send-cancel"
      disabled={actions.cancellingSend}
      onClick={() => void actions.cancelSendNow()}
    >
      Cancel
    </button>
  );
}
function HeldSendLine({ ask, seconds }: { ask: Ask; seconds: number }) {
  const actions = useAskActions(ask, "tray", false);
  return (
    <div className="team-tray-held">
      <Icon name="Clock" className="size-3.5" />
      <span className="team-tray-held-title" title={askFullText(ask)}>{ask.title}</span>
      <span className="team-held-count" role="timer" aria-live="off">
        · {heldVerb(ask)} in {seconds} s
      </span>
      <span>·</span>
      <CancelSend actions={actions} />
      {actions.notice && <p role="status" className="team-notice">{actions.notice}</p>}
    </div>
  );
}
const ANSWERED_VERB: Record<string, string> = {
  Approve: "Approved",
  Accept: "Accepted",
  Continue: "Continued",
  Merge: "Approved",
};
/** A receipt (HANDOFF §3.8): when you answered, then what happened. */
function AskReceipt({
  ask,
  member,
  actions,
  now,
  grants,
  reconfirm = false,
}: {
  ask: Ask;
  member?: Member;
  actions: AskActions;
  now: number;
  grants: readonly Grant[];
  reconfirm?: boolean;
}) {
  const chosen = ask.options.find((o) => o.id === ask.answer?.option);
  const label = chosen ? optionLabel(chosen) : undefined;
  const verb =
    ANSWERED_VERB[label ?? ""] ??
    (label
      ? ask.verb === "Decide"
        ? `Chose ${label.split(" · ")[0]}`
        : label
      : "Answered");
  const held = isHeldSend(ask, grants);
  const seconds = heldSeconds(ask, now, grants);
  const source = answerSource(ask.answer);
  const failed = !held && !ask.after.ranAt && !!ask.after.failure;
  return (
    <>
      <div
        className="team-receipt team-receipt-row"
        data-held={held ? "" : undefined}
        data-failed={failed ? "" : undefined}
      >
        <Icon
          name={held ? "Clock" : failed ? "TriangleAlert" : "Check"}
          className="team-receipt-icon size-3.5"
        />
        <div className="team-receipt-text">
          <p className="team-receipt-title">{ask.title}</p>
          <p>
            {verb} {ask.answer ? time(ask.answer.at) : ""} ·{" "}
            {ask.after.ranAt ? (
              isMergeAsk(ask)
                ? `merged ${time(ask.after.ranAt)} · can't be undone`
                : isSendAsk(ask)
                ? `sent ${time(ask.after.ranAt)} · can't be unsent`
                : ask.after.ranBy === "harbormaster"
                  ? `ran ${time(ask.after.ranAt)} (by Harbormaster)`
                  : `ran ${time(ask.after.ranAt)} (reported by ${member?.name ?? "the member"})`
            ) : held ? (
              <>
                <span className="team-receipt-held" role="timer" aria-live="off">
                  {heldVerb(ask)} in {seconds} s
                </span>
                {" · "}
                <CancelSend actions={actions} />
              </>
            ) : ask.after.failure ? (
              <span className="team-receipt-failed">
                failed {time(ask.after.failure.at)}: {ask.after.failure.reason} · the approval&apos;s use was spent; ask again
              </span>
            ) : (
              "waiting to run"
            )}
            {ask.after.revocable && !held && (
              <>
                {" · "}
                <button
                  type="button"
                  className="team-link"
                  onClick={() => void actions.revokeNow()}
                >
                  Wasn't me? Pause and revoke
                </button>
              </>
            )}
          </p>
        </div>
        {source && (
          <span
            className="team-provenance"
            title={`Answered in ${answerSurface(ask.answer?.surface ?? "")}`}
          >
            {source}
          </span>
        )}
      </div>
      {reconfirm && <Reconfirm actions={actions} />}
    </>
  );
}
export function AskView({
  ask,
  state,
  surface = "today",
  full = false,
  move,
}: {
  ask: Ask;
  state: TeamState;
  surface?: AskSurface;
  full?: boolean;
  /** Its Your move row: one-line title, "asker · project · age". */
  move?: YourMoveItem;
}) {
  const actions = useAskActions(ask, surface, full);
  const member = state.members.find((m) => m.id === ask.memberId);
  const now = useTeamTick(state);
  // A merge waiting out its hold shows its countdown and Cancel, not the confirm.
  const held = isHeldSend(ask, state.grants);
  const answered = ask.state === "answered" || held;
  const reconfirm = needsReconfirm(ask, state.grants);
  const dueText = answered ? null : dueLabel(ask, now);
  if (answered && (surface === "tray" || surface === "today"))
    return (
      <article className="team-ask" data-state="answered" aria-label={askFullText(ask)}>
        <AskReceipt ask={ask} member={member} actions={actions} now={now} grants={state.grants} reconfirm={reconfirm} />
        {actions.notice && (
          <p role="status" className="team-notice">
            {actions.notice}
          </p>
        )}
      </article>
    );
  return (
    <article
      className="team-ask"
      data-state={ask.state}
      data-move={move ? "" : undefined}
      data-actions={move && yourMoveActionsBelow(move, ask) ? "below" : undefined}
      aria-label={askFullText(ask)}
    >
      <div className="team-ask-heading">
        <TeamAvatar name={member?.name ?? "Team"} member={member} />
        <div className="min-w-0 flex-1">
          <h3 title={askFullText(ask)}>
            <span className="team-ask-title">{ask.title}</span>
            {dueText && (
              <span
                className="team-due"
                data-overdue={dueText === "overdue" ? "" : undefined}
              >
                {" "}
                · {dueText}
              </span>
            )}
          </h3>
          <p className={answered ? "hidden" : ""} title={askMeta(ask, member)}>
            {move ? yourMoveMeta(move, now) : askMeta(ask, member)}
          </p>
        </div>
      </div>

      {full && ask.context && ask.state !== "confirming" && (
        <div className="team-scope whitespace-pre-wrap">{ask.context}</div>
      )}
      {ask.state === "confirming" && !held ? (
        <AskConfirm ask={ask} member={member} actions={actions} />
      ) : ask.state === "verifying" && !held ? (
        <>
          <p className="team-receipt">Checking the effect…</p>
          {reconfirm && <Reconfirm actions={actions} />}
        </>
      ) : answered ? (
        <AskReceipt ask={ask} member={member} actions={actions} now={now} grants={state.grants} reconfirm={reconfirm} />
      ) : ask.state === "open" ? (
        <AskButtons ask={ask} members={state.members} stale={state.staleRecommendations} actions={actions} />
      ) : (
        <p className="team-receipt">{closedAskText(ask)}</p>
      )}
      {actions.notice && (
        <p role="status" className="team-notice">
          {actions.notice}
        </p>
      )}
    </article>
  );
}
/**
 * The composer strip (HANDOFF §3.5): one 36 px row above a blocked chat's
 * composer. Confirming, receipts and the held send open in place.
 */
function AskStripRow({ ask, state }: { ask: Ask; state: TeamState }) {
  const actions = useAskActions(ask, "strip", false);
  const member = state.members.find((m) => m.id === ask.memberId);
  const now = teamClock();
  const dueText = dueLabel(ask, now);
  const meta = [member?.name ?? "Team", dueText].filter(Boolean).join(" · ");
  const reconfirm = needsReconfirm(ask, state.grants);
  const rec = askRecommendation(ask, state.members, state.staleRecommendations);
  if (ask.state !== "open")
    return (
      <div className="team-strip-box" data-state={ask.state}>
        {ask.state === "confirming" && !isHeldSend(ask, state.grants) ? (
          <>
            <p className="team-strip-context">
              {member?.name ?? "Team"} · {ask.title}
            </p>
            <AskConfirm ask={ask} member={member} actions={actions} />
          </>
        ) : ask.state === "answered" || isHeldSend(ask, state.grants) ? (
          <AskReceipt ask={ask} member={member} actions={actions} now={now} grants={state.grants} reconfirm={reconfirm} />
        ) : ask.state === "verifying" ? (
          <>
            <p className="team-strip-context">
              {ask.title} · checking the effect…
            </p>
            {reconfirm && <Reconfirm actions={actions} />}
          </>
        ) : (
          <p className="team-strip-context">{closedAskText(ask)}</p>
        )}
        {actions.notice && (
          <p role="status" className="team-notice">
            {actions.notice}
          </p>
        )}
      </div>
    );
  return (
    <div className="team-strip-box" data-state="open">
      <div
        className="team-strip-row"
        role="group"
        aria-label={`Needs you: ${askFullText(ask)}`}
      >
        <span className="team-dot" aria-hidden="true" />
        <span className="team-strip-label">needs you</span>
        <span className="team-strip-text" title={`${askFullText(ask)} · ${meta}`}>
          <span className="team-strip-title">{ask.title}</span>
          <span
            className="team-strip-meta"
            data-overdue={dueText === "overdue" ? "" : undefined}
          >
            {" "}
            · {meta}
          </span>
        </span>
        <AskButtons ask={ask} members={state.members} stale={state.staleRecommendations} actions={actions} small />
      </div>
      {rec && (
        <p className="team-strip-recommends" data-chief={rec.chief ? "" : undefined}>
          {recommendationText(rec)}
        </p>
      )}
      {actions.notice && (
        <p role="status" className="team-notice">
          {actions.notice}
        </p>
      )}
    </div>
  );
}
/** Re-render when a receipt ends, a held send counts down or an ask turns overdue. */
function useTeamTick(state: TeamState) {
  const [, bump] = useState(0);
  const now = teamClock();
  const held = state.asks.some((a) => isHeldSend(a, state.grants));
  const upcoming = state.asks
    .flatMap((a) => [
      receiptExpiresAt(a),
      a.due && ["open", "confirming", "verifying"].includes(a.state)
        ? Date.parse(a.due)
        : NaN,
    ])
    .filter((t) => t > now);
  const soonest = upcoming.length ? Math.min(...upcoming) : null;
  useEffect(() => {
    if (soonest === null && !held) return;
    const wait = held ? 1000 : Math.max(250, (soonest ?? now) - now + 50);
    const timer = setTimeout(
      () => bump((n) => n + 1),
      Math.min(wait, 2 ** 31 - 1),
    );
    return () => clearTimeout(timer);
  });
  return now;
}
function NextAsk({ next }: { next: NextLine }) {
  const navigate = useBbNavigate();
  const more = nextLineText(next);
  return (
    <button
      type="button"
      className="team-next"
      onClick={() =>
        next.ask.threadId
          ? navigate.toThread(next.ask.threadId)
          : navigate.toPluginPanel(PANEL_PATH, { subPath: "" })
      }
    >
      <span className="team-next-label">Next:</span>
      <span className="team-next-title">{next.ask.title}</span>
      {more && <span className="team-next-more">· {more}</span>}
      <Icon name="ArrowRight" className="team-next-arrow size-3.5" />
    </button>
  );
}
/**
 * The tray's fold, kept per chat: it starts folded, and stays the way the
 * owner left it in that chat (across reloads, in this browser).
 */
function useFolded(threadId: string): [boolean, (value: boolean) => void] {
  return useStoredFold(trayFoldKey(threadId));
}
/** A fold kept in the browser's storage under `key`: folded unless the owner opened it there. */
function useStoredFold(key: string): [boolean, (value: boolean) => void] {
  const read = () => {
    try {
      return trayFolded(globalThis.localStorage?.getItem(key));
    } catch {
      return true;
    }
  };
  const [folded, setFolded] = useState(read);
  // Another chat's tray (the composer can move between chats) reads its own.
  useEffect(() => setFolded(read()), [key]);
  return [
    folded,
    (value) => {
      setFolded(value);
      try {
        globalThis.localStorage?.setItem(key, value ? "1" : "0");
      } catch {
        // Folding still works for this view without storage.
      }
    },
  ];
}
/**
 * The ask tray (HANDOFF §3.6): above the chief's composer only. Calm by
 * default: folded to one line, "3 things could use you · Nora recommends:
 * …", until the owner opens it in this chat. Open, it shows the first three
 * asks, most urgent first, then Show all for Today. Asks whose work is
 * already done stay out.
 */
export function TeamAskTray({ state, threadId }: { state: TeamState; threadId?: string }) {
  const now = useTeamTick(state);
  const navigate = useBbNavigate();
  const [folded, setFolded] = useFolded(threadId ?? chiefOf(state)?.homeThreadId ?? "");
  const model = trayModel(state, now);
  if (!model) return null;
  const firstReceipt = model.rows.find((a) => a.state === "answered");
  const rec = model.recommended;
  const rest = model.rows.filter((a) => !model.pinned.includes(a));
  const scrolls = model.proposals.length + rest.length + model.more + model.cleanup.length > 0;
  const askRow = (ask: Ask) => (
    <Fragment key={ask.id}>
      <AskView ask={ask} state={state} surface="tray" />
      {model.next && ask === firstReceipt && <NextAsk next={model.next} />}
    </Fragment>
  );
  return (
    <section
      className="boat-ui team-ask-tray"
      data-folded={folded ? "true" : undefined}
      aria-label="Waiting on you"
    >
      <h2 className="team-tray-head">
        <button
          type="button"
          className="team-tray-toggle"
          aria-expanded={!folded}
          // The folded line shows two lines at most; the whole of it is its tooltip.
          title={rec ? foldedSummary(model.waiting, rec.ask, rec.rec) : undefined}
          onClick={() => setFolded(!folded)}
        >
          <span
            className="team-dot"
            data-overdue={model.overdue ? "" : undefined}
            aria-hidden="true"
          />
          <span className="team-tray-count">{trayCountText(model.waiting)}</span>
          {folded && rec ? (
            <span className="team-tray-hint" data-clamp="">
              {`· ${rec.rec.by?.name ?? "The team"} recommends: ${optionLabel(rec.rec.option)}`}
            </span>
          ) : !folded && model.waiting > 1 ? (
            <span className="team-tray-hint">· most urgent first</span>
          ) : null}
          <Icon name="ChevronRight" className="team-tray-chevron size-3.5" />
          <span className="sr-only">{folded ? "Show them" : "Fold"}</span>
        </button>
      </h2>
      {model.held
        .filter(({ ask }) => folded || !model.rows.some((row) => row.id === ask.id))
        .map(({ ask, seconds }) => (
          <HeldSendLine key={ask.id} ask={ask} seconds={seconds} />
        ))}
      {!folded && (
        <>
          {/* Due asks stay on top, outside the scrolling part, however long Cleanup gets. */}
          {model.pinned.length > 0 && (
            <div className="team-tray-rows team-tray-pinned">{model.pinned.map(askRow)}</div>
          )}
          {scrolls && (
            <div className="team-tray-rows team-tray-scroll">
              {model.proposals.map((proposal) => (
                <CheckProposalCard
                  key={proposal.id}
                  proposal={proposal}
                  state={state}
                  now={now}
                  // Its Your move row says whose project it is (the lead), as on Today.
                  row={state.yourMove?.find((row) => row.proposalId === proposal.id)}
                />
              ))}
              {rest.map(askRow)}
              {model.more > 0 && (
                <button
                  type="button"
                  className="team-tray-all"
                  onClick={() => navigate.toPluginPanel(PANEL_PATH, { subPath: "" })}
                >
                  {`Show all · ${model.more} more`}
                </button>
              )}
              {model.cleanup.length > 0 && (
                <TrayCleanup
                  asks={model.cleanup}
                  state={state}
                  threadId={threadId ?? chiefOf(state)?.homeThreadId ?? ""}
                />
              )}
            </div>
          )}
        </>
      )}
    </section>
  );
}
/**
 * Housekeeping at the bottom of the tray, folded until the owner opens it
 * (kept per chat, like the tray's fold). Its heading sits directly in the
 * tray's scrolling part and sticks to its top or bottom edge, so the fold
 * and Clear all are always on screen, however many cards it holds. Clear
 * all lets go of every card in it after one confirm (in the heading too, so
 * it opens where the owner tapped), archiving each task's work first
 * (src/team/cleanup.ts); Undo stays for 10 s. A card it kept says why.
 */
function TrayCleanup({ asks, state, threadId }: { asks: Ask[]; state: TeamState; threadId: string }) {
  const [folded, setFolded] = useStoredFold(trayCleanupKey(threadId));
  const open = !folded;
  const setOpen = (value: boolean) => setFolded(!value);
  const id = useId();
  const clear = useClearAll();
  const clearable = clearAllAsks(asks, state);
  const working = asks.some((a) => state.cleanup?.busy.includes(a.id));
  const [confirming, setConfirming] = useState(false);
  return (
    <>
      <div className="team-tray-cleanup-head team-tray-sticky">
        <button
          type="button"
          className="team-tray-all team-tray-fold"
          aria-expanded={open}
          aria-controls={id}
          onClick={() => setOpen(!open)}
        >
          <Icon name="ChevronRight" className="team-move-chevron size-3.5" />
          Cleanup
        </button>
        {(clearable.length > 0 || working) && (
          <button
            type="button"
            className="team-tray-clear"
            disabled={working || clear.pending || clearable.length === 0}
            aria-expanded={confirming}
            onClick={() => setConfirming(!confirming)}
          >
            {working ? "Clearing…" : "Clear all"}
          </button>
        )}
        {confirming && clearable.length > 0 && (
          <div className="team-confirm team-clear-confirm" role="group" aria-label="Clear all">
            <p>{clearAllQuestion(clearable.length)}</p>
            <div className="team-actions">
              <Button
                size="sm"
                data-kind="primary"
                disabled={clear.pending}
                onClick={() => void clear.run(clearable).then(() => setConfirming(false))}
              >
                Let all go
              </Button>
              <Button size="sm" variant="outline" data-kind="secondary" disabled={clear.pending} onClick={() => setConfirming(false)}>
                Cancel
              </Button>
            </div>
          </div>
        )}
      </div>
      {open && (
        <div id={id} className="team-tray-rows team-tray-cleanup">
          {asks.map((ask) => {
            const kept = clearAllKept(ask, state);
            return (
              <Fragment key={ask.id}>
                <AskView ask={ask} state={state} surface="tray" />
                {kept && <p className="team-cleanup-kept" role="note">{kept}</p>}
              </Fragment>
            );
          })}
        </div>
      )}
    </>
  );
}
/**
 * Clear all's tap, after its confirm: confirmClearAll with the cards the
 * confirm counted, then a toast with Undo for 10 s (undoClearAll keeps every
 * card not let go yet). The owner's consent is made on the server, in the
 * handler, never here.
 */
function useClearAll() {
  const start = experimental_useRpcMutation({ contract: teamRpcContract, method: "confirmClearAll" });
  const undo = experimental_useRpcMutation({ contract: teamRpcContract, method: "undoClearAll" });
  const prove = useOwnerGesture();
  const [proving, setProving] = useState(false);
  return {
    pending: start.isPending || proving,
    run: async (asks: readonly Ask[]) => {
      try {
        const items = asks.map((a) => ({ askId: a.id, revision: a.revision }));
        // The tap is proven by its message in Nora's chat, sent through its composer (src/team/gestures.ts).
        setProving(true);
        const gesture = await prove({ kind: "clearAll", items }).finally(() => setProving(false));
        const result = await start.mutate({ items, gesture });
        if (result.count === 0) {
          toast("Nothing to let go", { duration: 3000, description: "These cards changed. Check them again." });
          return;
        }
        toast(`Letting go of ${result.count} old item${result.count === 1 ? "" : "s"}`, {
          duration: Math.max(1000, Date.parse(result.undoUntil) - teamClock()),
          description: result.count === 1 ? "Its work is archived first." : "Their work is archived first.",
          action: {
            label: "Undo",
            onClick: () =>
              void undo
                .mutate({ jobId: result.jobId })
                .then(({ stopped }) => toast(stopped ? `Kept ${stopped} item${stopped === 1 ? "" : "s"}` : "Already let go", { duration: 3000 }))
                .catch(showError),
          },
        });
      } catch (error) {
        showError(error);
      }
    },
  };
}
/** The strip above a chat that an ask blocks. */
export function TeamAskStrip({
  state,
  threadId,
}: {
  state: TeamState;
  threadId: string;
}) {
  const now = useTeamTick(state);
  const model = stripModel(state, threadId, now);
  if (!model) return null;
  return (
    <div className="boat-ui team-ask-strip" aria-label="Waiting on you">
      {model.rows.map((ask) => (
        <AskStripRow key={ask.id} ask={ask} state={state} />
      ))}
      {model.next && <NextAsk next={model.next} />}
    </div>
  );
}
/**
 * The one Team surface beside a chat's composer, registered as a bare
 * composer banner: the tray in the chief's home, the strip in a chat an ask
 * blocks, nothing elsewhere. Nothing goes in the thread context card.
 */
export function TeamComposerAsks() {
  const composer = useComposer();
  const threadId =
    composer.scope.kind === "thread" ? composer.scope.threadId : "";
  const { data } = useTeam();
  const role = askSurfaceRole(data, threadId);
  if (!data || !role) return null;
  return role === "tray" ? (
    <TeamAskTray state={data} threadId={threadId} />
  ) : (
    <TeamAskStrip state={data} threadId={threadId} />
  );
}
/** Re-render each minute so "12 min ago" stays true; reads no data. */
function useMinuteTick() {
  const [, bump] = useState(0);
  useEffect(() => {
    const timer = setInterval(() => bump((n) => n + 1), 60_000);
    return () => clearInterval(timer);
  }, []);
  return teamClock();
}
/**
 * A project's proposed checks, in the tray and in Your move, to read: the
 * exact commands, what they replace, and how the owner applies them (their
 * own words in the chief's chat, naming the proposal's id). Nothing here
 * applies them: bb can't tell its app from a client using its CLI. In Your
 * move, Open goes to the chief's chat.
 */
function CheckProposalCard({
  proposal,
  state,
  now,
  row,
}: {
  proposal: CheckProposalView;
  state: TeamState;
  now: number;
  row?: YourMoveItem;
}) {
  const navigate = useBbNavigate();
  const member = row ? state.members.find((m) => m.id === row.memberId) : undefined;
  const asker = row?.asker ?? "Harbormaster";
  const chief = chiefOf(state);
  const title = `Checks proposed for ${proposal.projectName}`;
  const home = row?.threadId ?? null;
  return (
    <article
      className="team-ask"
      data-state="open"
      data-move={row ? "" : undefined}
      data-kind="checks"
      data-actions="below"
      aria-label={`${title}, ${proposal.id}`}
    >
      <div className="team-ask-heading">
        <TeamAvatar name={asker} member={member} />
        <div className="min-w-0 flex-1">
          <h3 title={`${title} · ${checksNowText(proposal)} ${checksApprovalText(proposal, chief?.name ?? null)}`}>
            <span className="team-ask-title">{title}</span>
          </h3>
          <p>{[asker, proposal.projectName, proposal.id, ageText(proposal.at, now)].join(" · ")}</p>
        </div>
      </div>
      <CheckProposalLines proposal={proposal} chief={chief?.name ?? null} />
      {home && (
        <div className="team-actions">
          <Button size="sm" data-kind="secondary" variant="outline" onClick={() => navigate.toThread(home)}>
            {`Open ${chief?.name ?? "the chief"}'s chat`}
          </Button>
        </div>
      )}
    </article>
  );
}
/**
 * One Your move row that isn't a Team ask: Ship or Merge (the owner's own
 * request, the same as the overview's buttons: it opens the confirmation in the
 * task's chat), or Open for a blocker that needs the owner elsewhere.
 */
function YourMoveRow({
  row,
  state,
  now,
}: {
  row: YourMoveItem;
  state: TeamState;
  now: number;
}) {
  const navigate = useBbNavigate();
  const ship = useShipRequest();
  const merge = useMergeRequest();
  const undo = useAutoShipUndo();
  const openDelivery = useOpenDelivery();
  const member = state.members.find((m) => m.id === row.memberId);
  const action = yourMoveAction(row);
  if (action?.kind === "checks") {
    const proposal = state.checkProposals?.find((entry) => entry.id === action.proposalId);
    return proposal ? <CheckProposalCard proposal={proposal} state={state} now={now} row={row} /> : null;
  }
  const open = (target: YourMoveAction) => {
    if (target.kind === "open-thread") navigate.toThread(target.threadId);
    else if (target.kind === "open-task")
      navigate.toPluginPanel(PANEL_PATH, { subPath: taskSubPath(target.taskId) });
    else if (target.kind === "open-sign-in")
      navigate.toPluginPanel(PANEL_PATH, { subPath: "sign-in" });
  };
  return (
    <article
      className="team-ask"
      data-state="open"
      data-move=""
      data-kind={row.kind}
      data-actions={yourMoveActionsBelow(row) ? "below" : undefined}
      aria-label={yourMoveFullText(row)}
    >
      <div className="team-ask-heading">
        <TeamAvatar name={row.asker} member={member} />
        <div className="min-w-0 flex-1">
          <h3 title={yourMoveTooltip(row)}>
            <span className="team-ask-title">{row.title}</span>
          </h3>
          <p>{yourMoveMeta(row, now)}</p>
        </div>
      </div>
      {action && (
        <div className="team-actions">
          {action.kind === "undo" ? (
            <>
              <Button
                size="sm"
                data-kind="secondary"
                variant="outline"
                disabled={undo.pending}
                onClick={() => void undo.run(action.autoShipId)}
              >
                {undo.pending ? "Undoing…" : "Undo"}
              </Button>
              {action.projectId && (
                <Button
                  size="sm"
                  data-kind="secondary"
                  variant="ghost"
                  onClick={() => openDelivery(action.projectId!)}
                >
                  Auto-ship settings
                </Button>
              )}
            </>
          ) : action.kind === "ship" || action.kind === "merge" ? (
            <Button
              size="sm"
              data-kind="primary"
              disabled={ship.pending || merge.pending}
              onClick={() =>
                void (action.kind === "ship" ? ship : merge).run(action.taskId)
              }
            >
              {(action.kind === "ship" ? ship : merge).pending
                ? "Opening…"
                : action.label}
              <Icon name="Lock" className="size-3" />
            </Button>
          ) : action.kind === "decide" ? (
            <DecideButtons
              action={action}
              onOpen={() =>
                action.threadId &&
                open({ kind: "open-thread", threadId: action.threadId })
              }
            />
          ) : action.kind !== "answer" ? (
            <Button
              size="sm"
              data-kind="secondary"
              variant="outline"
              onClick={() => open(action)}
            >
              Open
            </Button>
          ) : null}
        </div>
      )}
      {action?.kind === "decide" && rowRecommendationText(row) && (
        <p className="team-recommends">{rowRecommendationText(row)}</p>
      )}
    </article>
  );
}
/**
 * A decision's own options as Decide buttons, the recommended one first and
 * primary. A tap is the overview's answer: queued with Undo, then
 * answerDecision, and its result shows as a short toast (the row leaves once
 * it's answered). Long options wrap; none is ever cut. Open goes to the
 * lead's chat to answer in your own words.
 */
function DecideButtons({
  action,
  onOpen,
}: {
  action: Extract<YourMoveAction, { kind: "decide" }>;
  onOpen: () => void;
}) {
  const answer = useDecisionAnswer(action.decisionId, action.recommended, {
    announce: true,
  });
  if (answer.outcome)
    return (
      <span role="status" className="team-queued">
        {answer.outcome}
      </span>
    );
  if (answer.queued)
    return (
      <>
        <span role="status" className="team-queued">
          Queued: {answer.queued.answer}
        </span>
        <Button size="sm" data-kind="secondary" variant="outline" onClick={answer.undo}>
          Undo
        </Button>
      </>
    );
  return (
    <>
      {action.options.map((option) => (
        <Button
          key={option}
          size="sm"
          data-kind={option === action.recommended ? "primary" : "secondary"}
          data-recommended={option === action.recommended ? "" : undefined}
          variant={option === action.recommended ? "default" : "outline"}
          disabled={answer.busy}
          onClick={() => answer.choose(option)}
        >
          <span>{option}</span>
        </Button>
      ))}
      {action.threadId && (
        <Button size="sm" data-kind="text" variant="ghost" onClick={onOpen}>
          Open
        </Button>
      )}
    </>
  );
}
/** One lead's rows, newest first; the heading folds the group (no count: the tile owns it). */
function YourMoveLead({
  group,
  state,
  now,
}: {
  group: YourMoveGroup;
  state: TeamState;
  now: number;
}) {
  const [open, setOpen] = useState(true);
  const id = useId();
  return (
    <section className="team-move-group" aria-labelledby={`${id}-lead`}>
      <h3 className="team-move-lead" id={`${id}-lead`}>
        <button
          type="button"
          aria-expanded={open}
          aria-controls={id}
          onClick={() => setOpen(!open)}
        >
          <Icon name="ChevronRight" className="team-move-chevron size-3.5" />
          <TeamAvatar name={group.name} member={group.lead} />
          <span>{group.name}</span>
        </button>
      </h3>
      {open && (
        <div id={id} className="team-move-rows">
          {group.rows.map((row) => (
            <MoveRow key={row.key} row={row} state={state} now={now} />
          ))}
        </div>
      )}
    </section>
  );
}
/** One Your move row: its Team ask, or the row itself. */
function MoveRow({ row, state, now }: { row: YourMoveItem; state: TeamState; now: number }) {
  const ask = row.askId ? state.asks.find((a) => a.id === row.askId) : undefined;
  return ask ? (
    <AskView ask={ask} state={state} move={row} />
  ) : (
    <YourMoveRow row={row} state={state} now={now} />
  );
}
/** Fixture hook: draw Your move's folded groups open (previews read their rows). */
let foldsOpen = false;
export function openYourMoveFolds(open: boolean) {
  foldsOpen = open;
}
/** A folded group under Your move (Cleanup, Older, Recently retired): closed until the owner opens it. */
function YourMoveFold({ name, children }: { name: string; children: ReactNode }) {
  const [open, setOpen] = useState(foldsOpen);
  const id = useId();
  return (
    <section className="team-move-group team-move-fold" aria-labelledby={`${id}-head`}>
      <h3 className="team-move-lead" id={`${id}-head`}>
        <button
          type="button"
          aria-expanded={open}
          aria-controls={id}
          onClick={() => setOpen(!open)}
        >
          <Icon name="ChevronRight" className="team-move-chevron size-3.5" />
          <span>{name}</span>
        </button>
      </h3>
      {open && (
        <div id={id} className="team-move-rows">
          {children}
        </div>
      )}
    </section>
  );
}
/**
 * Something Harbormaster retired: its title, and why it no longer needs you.
 * Only the question went; Open goes to its chat or task, which are as they were.
 */
function RetiredRow({ item, state, now }: { item: RetiredItem; state: TeamState; now: number }) {
  const navigate = useBbNavigate();
  const member = state.members.find((m) => m.id === item.ask?.memberId);
  const asker = member?.name ?? "Harbormaster";
  return (
    <article
      className="team-ask"
      data-state="retired"
      data-move=""
      aria-label={`${item.title}: ${item.reason}`}
    >
      <div className="team-ask-heading">
        <TeamAvatar name={asker} member={member} />
        <div className="min-w-0 flex-1">
          <h3 title={item.ask ? askFullText(item.ask) : item.title}>
            <span className="team-ask-title">{item.title}</span>
          </h3>
          <p>{`${asker} · retired ${ageText(item.at, now)}`}</p>
        </div>
      </div>
      {(item.threadId || item.taskId) && (
        <div className="team-actions">
          <Button
            size="sm"
            data-kind="secondary"
            variant="outline"
            onClick={() =>
              item.threadId
                ? navigate.toThread(item.threadId)
                : navigate.toPluginPanel(PANEL_PATH, { subPath: taskSubPath(item.taskId!) })
            }
          >
            Open
          </Button>
        </div>
      )}
      <p className="team-receipt">{item.reason}</p>
    </article>
  );
}
export function TeamToday({ state }: { state: TeamState }) {
  const navigate = useBbNavigate();
  // Receipts and held sends tick by the second; ages need a minute.
  const now = useTeamTick(state);
  useMinuteTick();
  // Most urgent first; an answered ask keeps its place for its receipt, and
  // a held send stays there with its Cancel (§5.9).
  const sections = yourMoveSections(state, now);
  const rows = [
    ...sections.first,
    ...sections.groups.flatMap((g) => g.rows),
    ...sections.cleanup,
    ...sections.older,
  ];
  const shown = new Set(rows.flatMap((r) => (r.askId ? [r.askId] : [])));
  const retired = recentlyRetired(state, now);
  const listed = new Set(state.yourMove.flatMap((r) => (r.taskId ? [r.taskId] : [])));
  const beforeTeam = state.beforeTeam.filter((t) => !listed.has(t.taskId));
  const today = new Date(state.now).toDateString();
  const answered = state.asks
    .filter(
      (a) =>
        a.state === "answered" &&
        a.answer && !shown.has(a.id) &&
        new Date(a.answer.at).toDateString() === today,
    )
    .sort((a, b) => b.answer!.at.localeCompare(a.answer!.at));
  return (
    <div className="team-today">
      <div className="team-today-main">
        <section className="team-move" aria-labelledby="team-your-move">
          <h2 id="team-your-move">
            Your move <small>most urgent first</small>
          </h2>
          <p className="team-description">
            Everything waiting on you, from every lead and project.
          </p>
          {rows.length ? (
            <>
              {sections.first.length > 0 && (
                <div className="team-move-rows team-move-first">
                  {sections.first.map((row) => (
                    <MoveRow key={row.key} row={row} state={state} now={now} />
                  ))}
                </div>
              )}
              {sections.groups.map((group) => (
                <YourMoveLead key={group.key} group={group} state={state} now={now} />
              ))}
              {sections.cleanup.length > 0 && (
                <YourMoveFold name="Cleanup">
                  {sections.cleanup.map((row) => (
                    <MoveRow key={row.key} row={row} state={state} now={now} />
                  ))}
                </YourMoveFold>
              )}
              {sections.older.length > 0 && (
                <YourMoveFold name="Older">
                  {sections.older.map((row) => (
                    <MoveRow key={row.key} row={row} state={state} now={now} />
                  ))}
                </YourMoveFold>
              )}
            </>
          ) : (
            <p className="team-empty">You're all caught up.</p>
          )}
          {retired.length > 0 && (
            <YourMoveFold name="Recently retired">
              {retired.map((item) => (
                <RetiredRow key={item.key} item={item} state={state} now={now} />
              ))}
            </YourMoveFold>
          )}
        </section>
        {beforeTeam.length > 0 && (
          <details className="team-before">
            <summary>
              From before Team <span>({beforeTeam.length})</span>
            </summary>
            <p className="team-description">
              Ready work from before Team was enabled. Open its chat to pick it
              up.
            </p>
            {beforeTeam.map((task) => (
              <button
                key={task.taskId}
                type="button"
                onClick={() =>
                  task.threadId
                    ? navigate.toThread(task.threadId)
                    : navigate.toPluginPanel(PANEL_PATH, {
                        subPath: `task/${task.taskId}`,
                      })
                }
              >
                <span>{task.title}</span>
                <Icon name="ArrowUpRight" className="size-3.5" />
              </button>
            ))}
          </details>
        )}
        <section>
          <h2>Answered today</h2>
          {answered.length ? (
            answered.map((ask) => (
              <AskView key={ask.id} ask={ask} state={state} />
            ))
          ) : (
            <p className="team-empty">
              Your answers and their receipts will appear here.
            </p>
          )}
        </section>
        <section>
          <h2>Problems</h2>
          {state.incidents.filter((i) => !i.resolvedAt).length ? (
            state.incidents
              .filter((i) => !i.resolvedAt)
              .map((i) => (
                <div className="team-problem" key={i.id}>
                  <Icon name="TriangleAlert" className="size-4" />
                  <div>
                    {i.title}
                    <p>Since {time(i.createdAt)}</p>
                  </div>
                </div>
              ))
          ) : (
            <p className="team-empty">No open problems.</p>
          )}
        </section>
      </div>
      <aside className="team-today-rail">
        <h2>
          In progress <small>nothing needed from you</small>
        </h2>
        {state.assignments
          .filter((a) => ["running", "waiting", "delivered"].includes(a.status))
          .map((a) => (
            <div className="team-progress-row" key={a.id}>
              <strong>{a.title}</strong>
              <p>
                {state.members.find((m) => m.id === a.assignee)?.name} ·{" "}
                {a.status === "waiting" ? "waiting" : "working"}
              </p>
              {a.lastProgress && (
                <p>
                  {state.members.find((m) => m.id === a.assignee)?.name}'s plan:{" "}
                  {a.lastProgress}
                </p>
              )}
            </div>
          ))}
        <h2>Done today</h2>
        {state.assignments
          .filter(
            (a) =>
              a.outcome === "done" &&
              new Date(a.updatedAt).toDateString() === today,
          )
          .map((a) => (
            <div className="team-progress-row" key={a.id}>
              <strong>{a.title}</strong>
              <p>
                {state.members.find((m) => m.id === a.assignee)?.name} ·{" "}
                {a.result?.summary ?? "Done"}
              </p>
            </div>
          ))}
      </aside>
    </div>
  );
}
const flow = (a: Assignment, asks: Ask[]) =>
  asks.some(
    (k) =>
      k.assignmentId === a.id &&
      ["open", "confirming", "verifying"].includes(k.state),
  )
    ? "Needs you"
    : a.status === "closed"
      ? a.outcome === "done"
        ? "Done today"
        : a.outcome === "cancelled"
          ? "Cancelled"
          : "Stopped"
      : a.status === "paused"
        ? "Paused · stopped early"
        : a.status === "waiting"
          ? "Waiting"
          : a.status === "queued"
            ? "Queued"
            : "Running";
export function TeamBoard({
  state,
  initialSelected = null,
}: {
  state: TeamState;
  initialSelected?: string | null;
}) {
  const [selected, setSelected] = useState<string | null>(initialSelected);
  const active = state.assignments.find((a) => a.id === selected);
  const groups = [
    "Needs you",
    "Running",
    "Waiting",
    "Paused · stopped early",
    "Queued",
    "Done today",
    "Stopped",
    "Cancelled",
  ];
  return (
    <div className="team-board-layout">
      <div className="team-board">
        <div className="team-board-label">By flow</div>
        {groups.map((group) => {
          const rows = state.assignments.filter(
            (a) =>
              flow(a, state.asks) === group &&
              (a.status !== "closed" ||
                new Date(a.updatedAt).toDateString() ===
                  new Date(state.now).toDateString()),
          );
          return rows.length ? (
            <section key={group}>
              <h2>{group}</h2>
              {rows.map((a) => (
                <button
                  className="team-board-row"
                  key={a.id}
                  onClick={() => setSelected(a.id)}
                >
                  <span>
                    <strong>{a.title}</strong>
                    <small>
                      {state.members.find((m) => m.id === a.assignee)?.name} ·{" "}
                      {a.mode}
                    </small>
                  </span>
                  <span>
                    {a.lastProgress ?? `${a.turns} of ${a.maxTurns} turns`}
                  </span>
                  <Icon name="ChevronRight" className="size-4" />
                </button>
              ))}
            </section>
          ) : null;
        })}
        {!state.assignments.length && (
          <p className="team-empty">
            Ask your chief to assign the first piece of work.
          </p>
        )}
      </div>
      {active && (
        <aside className="team-detail">
          <button className="team-link" onClick={() => setSelected(null)}>
            Close details
          </button>
          <h2>{active.title}</h2>
          <p>
            {state.members.find((m) => m.id === active.assignee)?.name} ·{" "}
            {flow(active, state.asks)}
          </p>
          {state.asks
            .filter(
              (a) =>
                a.assignmentId === active.id &&
                ["open", "confirming", "verifying"].includes(a.state),
            )
            .map((a) => (
              <AskView key={a.id} ask={a} state={state} surface="board" full />
            ))}
          <h3>Brief</h3>
          <p className="whitespace-pre-wrap">{active.brief}</p>
          <h3>Done when</h3>
          <p>{active.doneWhen || "An answer"}</p>
          <h3>Progress</h3>
          <p>
            {active.lastProgress
              ? `${state.members.find((m) => m.id === active.assignee)?.name}'s plan: ${active.lastProgress}`
              : "No progress reported"}
          </p>
          <p>
            {active.turns} of {active.maxTurns} turns · due{" "}
            {due(active.deadline)}
          </p>
          {active.result && (
            <>
              <h3>Result reported by the member</h3>
              <p>{active.result.summary}</p>
              <p>{active.result.evidence}</p>
            </>
          )}
          <h3>Delivery receipts</h3>
          {state.receipts
            .filter((r) => r.assignmentId === active.id)
            .map((r) => (
              <p key={r.id}>
                {receiptKind[r.kind]} · {receiptState[r.state]} ·{" "}
                {time(r.updatedAt)}
              </p>
            ))}
        </aside>
      )}
    </div>
  );
}
export function TeamPage({
  state,
  section,
  children,
  initialSelected,
}: {
  state: TeamState;
  section: string;
  initialSelected?: string;
  children?: ReactNode;
}) {
  const navigate = useBbNavigate();
  const askId = section.startsWith("ask/") ? section.slice(4) : null;
  const ask = state.asks.find((a) => a.id === askId);
  return (
    <div className="boat-ui team-page h-full overflow-y-auto">
      <header className="team-page-heading">
        <div>
          <h1>Team</h1>
          <p>Work moving forward, with you in the loop.</p>
        </div>
        <AskNoraEntry state={state} />
      </header>
      <nav className="team-tabs" aria-label="Team pages">
        {["today", "board", "sandboxes", "usage", "projects"].map((tab) => (
          <button
            key={tab}
            aria-current={
              section === tab || (!section && tab === "today")
                ? "page"
                : undefined
            }
            onClick={() =>
              navigate.toPluginPanel(PANEL_PATH, {
                subPath: tab === "today" ? "" : tab,
              })
            }
          >
            {tab[0].toUpperCase() + tab.slice(1)}
          </button>
        ))}
      </nav>
      {askId ? (
        <main className="team-confirm-page">
          <button
            className="team-link"
            onClick={() => navigate.toPluginPanel(PANEL_PATH, { subPath: "" })}
          >
            Back to Today
          </button>
          {ask ? (
            <AskView ask={ask} state={state} surface="confirm-view" full />
          ) : (
            <p>This ask is no longer available.</p>
          )}
        </main>
      ) : section === "board" ? (
        <TeamBoard state={state} initialSelected={initialSelected} />
      ) : section === "today" || !section ? (
        <>
          <TeamToday state={state} />
          {children}
        </>
      ) : (
        children
      )}
    </div>
  );
}
export function TeamSettings() {
  const { data } = useTeam();
  const save = experimental_useRpcMutation({
    contract: teamRpcContract,
    method: "teamSave",
  });
  const resume = experimental_useRpcMutation({
    contract: teamRpcContract,
    method: "resumeTeamMember",
  });
  const [enableError, setEnableError] = useState("");
  const [name, setName] = useState("");
  const [rules, setRules] = useState("");
  const [standing, setStanding] = useState("");
  const chief = data?.members.find((m) => m.kind === "lead");
  useEffect(() => {
    setName(chief?.name ?? "Nora");
    setRules(data?.rules ?? "");
    setStanding(
      chief?.standingInstructions ??
        "## Always include\nRoute work and follow up on evidence.",
    );
  }, [chief?.revision, data?.rules]);
  if (!data) return null;
  return (
    <section className="team-settings">
      <h3>Team</h3>
      {data.members
        .filter((m) => m.status === "paused")
        .map((m) => (
          <p key={m.id}>
            {m.name} is paused.{" "}
            <Button
              size="sm"
              variant="outline"
              onClick={() =>
                void resume.mutate({ memberId: m.id }).catch(showError)
              }
            >
              Resume
            </Button>
          </p>
        ))}
      <label className="flex gap-2 items-center">
        <input
          type="checkbox"
          checked={data.enabled}
          disabled={save.isPending}
          onChange={(e) => {
            setEnableError("");
            void save.mutate({ enabled: e.target.checked }).catch((error) => {
              setEnableError("Team could not be changed. Please try again.");
              showError(error);
            });
          }}
        />
        {save.isPending && !data.enabled ? "Enabling Team…" : "Enable Team"}
      </label>
      {enableError && (
        <p role="alert" className="text-sm text-destructive">
          {enableError}
        </p>
      )}
      <p className="text-sm text-muted-foreground">
        A chief of staff and your existing project leads, with tracked work and
        asks.
      </p>
      {data.enabled && (
        <>
          <label>
            Chief's name
            <input
              value={name}
              maxLength={40}
              onChange={(e) => setName(e.target.value)}
            />
          </label>
          <label>
            Standing instructions
            <textarea
              rows={6}
              value={standing}
              onChange={(e) => setStanding(e.target.value)}
            />
          </label>
          <label>
            Team rules
            <textarea
              rows={5}
              placeholder="## Always include"
              value={rules}
              onChange={(e) => setRules(e.target.value)}
            />
          </label>
          <p className="text-xs text-muted-foreground">
            Use a ## Always include section: up to 900 characters for standing
            instructions, 350 for shared rules.
          </p>
          <Button
            size="sm"
            disabled={save.isPending}
            onClick={() =>
              void save
                .mutate({
                  enabled: true,
                  name,
                  standingInstructions: standing,
                  rules,
                })
                .catch(showError)
            }
          >
            Save Team
          </Button>
        </>
      )}
    </section>
  );
}
