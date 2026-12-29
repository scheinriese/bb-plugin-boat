import { useEffect, useRef, useState, type FormEvent } from "react";
import * as Dialog from "@radix-ui/react-dialog";
import * as bbApp from "@get-bb/plugin-sdk/app";
import {
  experimental_useRpcMutation,
  useBbNavigate,
  type PluginAppBuilder,
  type ExperimentalShortcutPresentation,
} from "@get-bb/plugin-sdk/app";
import { teamRpcContract, type TeamState } from "../contract-team";
import { TeamAvatar, openAsks, useTeam } from "./team";
import { teamDue, teamTime } from "../lib/team-copy";
import { askFullText, teamClock, isOverdue } from "./team-asks-logic";
import { PANEL_PATH } from "./format";
import { usePortalScopeProps } from "../lib/portal-scope";
import {
  closeAskNora,
  openAskNora,
  restoreAskNoraFocus,
  useAskNoraOpen,
} from "./ask-nora-state";
import "./ask-nora.css";

let hasAppOverlay = false;
export function registerAskNora(app: PluginAppBuilder) {
  hasAppOverlay = false;
  // Older hosts can still open the page's locally mounted dialog.
  if (typeof app.slots.experimental_appOverlay !== "function") return;
  try {
    app.slots.experimental_appOverlay({
      id: "ask-nora",
      component: AskNoraOverlay,
    });
    hasAppOverlay = true;
  } catch {
    return;
  }
  try {
    app.commands?.register?.({
      id: "ask-nora",
      title: "Team: Ask Nora",
      defaultShortcut: { key: "j", mod: true, shift: true },
      run: openAskNora,
    });
  } catch {
    /* The page entry remains usable on hosts without command support. */
  }
}
type CommandShortcutHook = (
  id: string,
) => ExperimentalShortcutPresentation | null;
function Shortcut() {
  const hook = (
    bbApp as typeof bbApp & {
      experimental_useCommandShortcut?: CommandShortcutHook;
    }
  ).experimental_useCommandShortcut;
  return hook ? <BoundShortcut useShortcut={hook} /> : <DefaultShortcut />;
}
function BoundShortcut({ useShortcut }: { useShortcut: CommandShortcutHook }) {
  const shortcut = useShortcut("ask-nora");
  return shortcut ? (
    <kbd aria-keyshortcuts={shortcut.ariaKeyshortcuts}>{shortcut.label}</kbd>
  ) : null;
}
// Hosts before the command-shortcut hook show a clearly labelled default.
function DefaultShortcut() {
  const mac =
    typeof navigator !== "undefined" &&
    /Mac|iPhone|iPad/.test(navigator.platform);
  return (
    <kbd title="Default shortcut · Rebind Ask Nora in bb's keyboard settings">
      {mac ? "⌘⇧J" : "Ctrl+Shift+J"}
    </kbd>
  );
}
export function AskNoraEntry({ state }: { state: TeamState }) {
  if (!state.enabled) return null;
  return (
    <>
      <button className="team-ask-nora-entry" onClick={openAskNora}>
        Ask Nora <Shortcut />
      </button>
      {!hasAppOverlay && <AskNoraOverlay />}
    </>
  );
}
export function AskNoraOverlay() {
  const open = useAskNoraOpen();
  const { data, isFetching } = useTeam();
  return <AskNoraDialog open={open} state={data} loading={isFetching} />;
}
export function AskNoraDialog({
  open,
  state,
  loading = false,
}: {
  open: boolean;
  state?: TeamState;
  loading?: boolean;
}) {
  const navigate = useBbNavigate();
  const send = experimental_useRpcMutation({
    contract: teamRpcContract,
    method: "askNora",
  });
  const [text, setText] = useState("");
  const [search, setSearch] = useState("");
  const [error, setError] = useState("");
  const busy = useRef(false);
  const session = useRef(0);
  const input = useRef<HTMLInputElement>(null);
  const scope = usePortalScopeProps();
  useEffect(() => {
    session.current++;
    if (open) {
      setText("");
      setSearch("");
      setError("");
    }
    return () => {
      session.current++;
    };
  }, [open]);
  const chief = state?.members.find((m) => m.kind === "lead");
  const asks = state?.enabled ? openAsks(state.asks, state) : [];
  // An adopted decision's concise title or any word of its full question.
  const rows = asks.filter((ask) =>
    [ask.title, askFullText(ask)].some((text) =>
      text.toLowerCase().includes(search.toLowerCase()),
    ),
  );
  const enabled = !!state?.enabled && !!chief?.homeThreadId;
  async function submit(event: FormEvent) {
    event.preventDefault();
    if (!enabled || !text.trim() || busy.current) return;
    busy.current = true;
    const sendingSession = session.current;
    setError("");
    try {
      await send.mutate({ text: text.trim() });
      if (sendingSession === session.current) closeAskNora();
    } catch (failure) {
      if (sendingSession === session.current)
        setError(
          failure instanceof Error
            ? failure.message
            : "Could not send. Check Nora's home chat before trying again.",
        );
    } finally {
      busy.current = false;
    }
  }
  return (
    <Dialog.Root
      open={open}
      onOpenChange={(value) => {
        if (!value) closeAskNora();
      }}
    >
      <Dialog.Portal>
        <Dialog.Overlay {...scope} className="boat-ui team-quick-ask-scrim" />
        <Dialog.Content
          {...scope}
          className="boat-ui team-quick-ask"
          aria-modal="true"
          aria-describedby={undefined}
          onOpenAutoFocus={(event) => {
            event.preventDefault();
            input.current?.focus();
          }}
          onCloseAutoFocus={(event) => {
            event.preventDefault();
            restoreAskNoraFocus();
          }}
        >
          <Dialog.Title className="sr-only">Ask Nora</Dialog.Title>
          <form
            onSubmit={submit}
            className="team-quick-ask-composer"
            aria-busy={send.isPending}
          >
            <TeamAvatar name={chief?.name ?? "Nora"} member={chief} fallback="nora" />
            <input
              ref={input}
              aria-label="Ask Nora anything"
              placeholder="Ask Nora anything"
              maxLength={4000}
              value={text}
              onChange={(event) => setText(event.target.value)}
              readOnly={!enabled || send.isPending}
            />
            <Shortcut />
            <button
              type="submit"
              className="sr-only"
              tabIndex={-1}
              disabled={!enabled || !text.trim() || send.isPending}
            >
              Send to Nora
            </button>
          </form>
          {!state ? (
            <p className="team-quick-ask-note" role="status">
              {loading ? "Loading Team…" : "Could not load Team. Try again."}
            </p>
          ) : !state.enabled ? (
            <p className="team-quick-ask-note" role="status">
              Team is off. Enable Team in settings to ask Nora.
            </p>
          ) : !chief?.homeThreadId ? (
            <p className="team-quick-ask-note" role="status">
              Nora's home chat is unavailable. Check Team settings.
            </p>
          ) : null}
          {error && (
            <p className="team-quick-ask-note" role="alert">
              {error}
            </p>
          )}
          {asks.length > 0 && (
            <section
              className="team-quick-ask-waiting"
              aria-label="Waiting on you"
            >
              <h2>Waiting on you</h2>
              {asks.length >= 20 && (
                <input
                  className="team-quick-ask-search"
                  aria-label="Search waiting asks"
                  placeholder="Search waiting asks"
                  value={search}
                  onChange={(event) => setSearch(event.target.value)}
                />
              )}
              <div className="team-quick-ask-list">
                {rows.map((ask, index) => {
                  const member = state?.members.find(
                    (m) => m.id === ask.memberId,
                  );
                  const now = teamClock();
                  const date = ask.due && new Date(ask.due);
                  const due = date
                    ? isOverdue(ask, now)
                      ? "overdue"
                      : `due ${date.toDateString() === new Date(now).toDateString() ? teamTime(ask.due!) : teamDue(ask.due!)}`
                    : null;
                  return (
                    <button
                      key={ask.id}
                      type="button"
                      className="team-quick-ask-row"
                      data-first={index === 0 || undefined}
                      onClick={() => {
                        closeAskNora();
                        // Confirm asks always use the existing confirmation view. No action is approved here.
                        if (ask.tier !== "confirm" && ask.threadId)
                          navigate.toThread(ask.threadId);
                        else
                          navigate.toPluginPanel(PANEL_PATH, {
                            subPath: `ask/${ask.id}`,
                          });
                      }}
                    >
                      <TeamAvatar
                        name={member?.name ?? "Member"}
                        member={member}
                      />
                      <span title={askFullText(ask)}>{ask.title}</span>
                      {due && (
                        <small data-overdue={isOverdue(ask, now) || undefined}>
                          {due}
                        </small>
                      )}
                    </button>
                  );
                })}
                {!rows.length && (
                  <p className="team-quick-ask-note">No matching asks.</p>
                )}
              </div>
            </section>
          )}
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
