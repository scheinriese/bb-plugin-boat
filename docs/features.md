# Features

Everything Harbormaster does, section by section. To get started, see
the [README](../README.md); for every setting, [settings.md](settings.md);
for orchestrators, [orchestrators.md](orchestrators.md).

## The Cloud agents page

![The Cloud agents page, lower part: ready to review, running tasks, previews and the sandboxes they run in](screenshots/sandboxes.png)

The page has three tabs:

- **Today:** counts, work that needs you, starting points, running work and
  a timeline. Task links lead back to their chats when available.
- **Sandboxes:** the chats using each sandbox, its measured size where
  available, state, and confirmed Resume, Stop and Delete actions. Weekly
  hours and cost remain unavailable when the plugin has no figures.
- **Projects:** project cards with add and edit sheets for repos, base
  branches, how work lands, sandbox size and the other project settings.

The header's **Start** opens bb's New thread screen. New users get starters;
the setup checklist is also available in the plugin's settings. The sidebar
badge counts work that needs you.

Task chats have a **Task** side-panel tab with **Overview**, **Reviews**,
**Transcript** and **Sandbox**. It shows the brief, report, branch and links,
recorded reviews, searchable transcript, measured memory and sandbox actions.
Chat transcripts use bb's own read-only log; the headless transcript contains
the messages and tool names Harbormaster reports. The plugin does not invent test
results, git totals, memory samples or costs when they are unavailable.

Source chats keep a **Cloud agents** tab for the work they started. A task
that still runs headless has its existing detail page and reply box, with
**Continue as a chat** when supported. See [How tasks
run](#how-tasks-run-in-boat-or-as-task-chats).

The sidebar footer's Harbormaster icon opens sandbox meters: sandboxes on, plan
hours remaining when reported; today's cost is currently unavailable. Only failures
are listed below the meters; an idle stopped sandbox is neutral. **All
sandboxes** opens the Sandboxes tab. Agent usage stays in bb's usage widget.

## Start from anywhere in bb

- **Any chat:** ask it to use a cloud agent. The `boat` skill teaches it
  `bb boat task start`. The chat gets a `[boat]` message when the task's
  turn ends, so you don't need to watch it.
- **The send menu:** **Send to a cloud agent** in an existing chat sends
  your message with a request to use one. On bb's New thread screen,
  **Start** and **Start as orchestrator** submit the native composer.
- **The environment menu:** **boat.dev sandbox** runs a whole chat in a
  sandbox, with a size chip next to it. Sizes your plan can't use are
  greyed out with boat's reason.
- **A task chat's header/context card:** an action suited to its state,
  such as Ship, Resume or Merge PR. Merge and Ship open an in-thread form;
  submitting the approval triggers fresh source checks before the action.
- **A chat's ⋯ menu:** **Manage tasks from this chat…** makes it the
  orchestrator for a project, after a dialog that says what changes.
  **Stop managing tasks…** undoes it.
- **A chat's task strip:** once a chat has started two or more tasks, the
  list ends with **Manage these tasks from this chat…** (the same dialog).
  Neither shows in Team's chats: every member's home chat, project leads'
  included, and the chats assignments run in.
- **bb's home screen and + menu:** starters for checking a repo, fixing a
  bug, and exploring a plan. The old **Start a cloud task** panel is no
  longer a primary entry point.

## New task

Start on bb's **New thread** screen. Pick the project and **boat.dev sandbox**
environment, then write the brief. The boat.dev chip exposes the available
sandbox sizes and snapshots. In the send menu, choose **Start** for one task
or **Start as orchestrator** to coordinate the project. The + menu inserts
a brief starter: **Check the repo runs**, **Fix a bug**, or **Explore and
plan**. A starter fills the draft; it does not launch work until you submit.

bb keeps control of the selected project, environment, provider, model,
effort, draft and provisioning. Harbormaster registers the resulting chat as a task;
it does not launch a second worker or replace bb's sandbox ownership.
Registering an existing chat does not establish its checkout branch, so
direct shipping is not offered for that adopted record.

Delegated work still uses `bb boat task start` and **How tasks run**. The
default is headless in boat; `--chat` requests a task chat for trusted repos,
and `--headless` requests the fallback explicitly. **Run a test task** remains
in setup for the repo-free setup check.

A good brief has the goal, the context (files, issues, earlier decisions),
the constraints, how to check the result, and anything special about the
pull request. The plugin adds the
checkout, the push rules and a report block at the end of the agent's
answer, and tells the agent to treat what it reads as data, not
instructions.

## Projects

A project is one or more GitHub repos, each with a base branch, plus the
boat environment its tasks start in. Single tasks don't need one, but a
project lets you set things once per repo, and every orchestrator works on
one. New installs start with none.

![Settings: projects with their repos, environment, secrets by name and GitHub access, then usage limits](screenshots/projects.png)

- Add one on **Cloud agents → Projects** (also linked from settings), or:
  ```sh
  bb boat project add --name "Web app" --repo acme/web@main --environment web
  ```
  Repeat `--repo` for more repos; the first is the main one, and tasks
  clone the others next to it.
- Per project: the boat environment, a snapshot tasks start from, the
  [sandbox size](#sandbox-sizes-and-memory) its tasks use, how work lands,
  **Run tasks as chats**, protected branches, instructions added to each
  task's brief, and an orchestrator rules file in its main repo.
- Choose Codex, Claude or No review for a project. A native task's explicit
  drawer choice overrides that preference; an unset project uses the global
  review default. Automatic native reviews wait for a reported PR and verify
  its branch and HEAD before dispatch and before publishing a verdict.
- From the command line:
  ```sh
  bb boat project set web-app --protected-branches "release, develop" --instructions-file house-rules.md
  ```
  `none` clears protected branches, instructions or the sandbox size.

## How tasks run: in boat, or as task chats

**How tasks run** decides what a task's agent is:

- **In boat** (default): headless in boat. You follow it on the Cloud
  agents page (transcript, report, reply box). No bb runs in the sandbox,
  and bb Connect isn't needed.
- **As chats for projects:** tasks on repos of projects with **Run tasks as
  chats** on are bb chats on their sandbox, nested under the chat that
  started them. Other repos still run in boat (with an "Untrusted repo"
  badge).
- **As chats everywhere:** every task is a task chat, unless its project
  has **Run tasks as chats** off.

A task becomes a chat only if every repo it clones may: a project's other
repo that's also in a project with **Run tasks as chats** off makes its
tasks headless (the task's history says so). A review runs the
way its task does, except that a task you made a chat against these rules
gets headless reviews. A sandbox that runs bb, or had it installed, takes
no repo these rules would run headless, not even for a headless task.

Open a task chat to watch every step or write to it; the plugin treats your
turn as part of the task. Ultracode (Claude) and Ultra (Codex) work there.
Task chats need bb Connect and take about a minute longer to start. Their
sandbox holds bb machine credentials, so keep them for repos you trust.

When a task chat's turn fails with a provider error (Bad Request) right
after you or the orchestrator steered it, the plugin retries the turn once:
it sends a follow-up into the chat that repeats the steer, and the task
shows **Retrying** meanwhile. The orchestrator hears of the turn when the
retry ends, and a retry that fails too is reported as failed, saying a retry
was already tried. Only an HTTP 400 or a bare "Bad Request" counts. There's
no retry when another message reached the chat or the chat was interrupted,
when the sandbox isn't running, or for other errors (usage limits, sign-in,
overloads, server or connection errors). The retry goes out now or never: it
starts a turn on the failed chat right away, and if bb would queue it instead
(another turn or a hold got there first), the plugin takes it back out at
once and skips it. One exception: if bb won't let the plugin remove it and
has grouped it with newer messages, those messages wait at most two minutes.
After that they go out, and the stale retry goes out once with them, since
holding back real input is worse than one repeated "continue".

Any other chat on this bb gets the same recovery, with **Recover any chat
after a steer Bad Request** on (Settings → Advanced; on by default). This
covers a local orchestrator steered by another agent's `bb thread tell`, for
example. Its turn failed with a Bad Request right after one or more messages
steered it, so the plugin sends it one new message: a turn that starts right
away, never a steer, and never left waiting in bb's queue (with the same
two-minute exception as above). That message
quotes those messages and, when the chat has an open goal, says the goal is
still open. On Codex, when the failed turn moved the goal from active to
blocked, the plugin also sends `/goal resume` once the recovery turn has
finished, unless the goal is going again, the chat was stopped, or a newer
message came in. The same rules apply: once per failed turn (kept across
reloads), no second try when the recovery's own turn fails, at most three an
hour per chat, and nothing for archived, deleted or stopped chats. The
plugin's log notes each recovery with the chat's id, and where its goal
stands once the recovery turn ends.

**Continue as a chat** on a headless task's page moves the task into a
task chat once its turn has ended. bb is installed on the task's sandbox
(about a minute; a stopped sandbox starts first), and a chat with the same
agent opens there, working in the task's checkout, with the brief, the
latest report and the messages so far (in a file outside the repo, so it's
never committed). The headless conversation stops, follow-ups go into the
chat, and the chat's first turn only reads up and sums up where the task
stands. There's no way back; the Transcript tab keeps the headless
conversation under "Before the move". If a step fails, the task stays
headless and its history says why.

- For repos How tasks run and your projects would run headless (the
  task's own, or one another task ran in that sandbox before), the dialog
  names them, and you tick "I trust …" first.
- The button is greyed out, with the reason under it, while the turn runs
  (wait for it to end, or **Interrupt** it), without bb Connect, while
  another open task shares the sandbox, or once the sandbox is gone.
- It isn't there for a sandbox the plugin didn't create, or one where
  another chat's bb runs: start a new task with Run as a chat instead
  (`--context-from <id>` gives it this one's brief and report). Nor for a
  review in its open task's sandbox: close that task first, keeping its
  sandbox.

From the command line, `bb boat task start` takes `--chat` or `--headless`
(what Run as a chat sends), and `bb boat task continue-as-chat <id>` moves a
task. `--headless` always works, apart from the sandbox rule above. `--chat`
and `continue-as-chat` need bb Connect and work only where these rules would
make the task a chat anyway: agents run the CLI, so for any other repo
they're refused and you decide on the task's page. Native starts are a
separate bb-owned chat flow, not a request to bypass those delegated-task
rules.
Orchestrators' `boat_dispatch` can ask for headless, never for a chat. The
confirm in the dialogs is a step in the UI, not a security boundary: an
agent that already has bb access could send it too (see
[SECURITY.md](../SECURITY.md)).

Idle sandboxes stop on their own: once a task's agent has finished and
waited **Stop idle sandboxes after** (an hour by default), its sandbox
stops. Their files and agent conversations survive and resume on the next
follow-up; anything the agent kept in memory or `/tmp` doesn't. Closing a
plugin-created task deletes its sandbox, unless another open task uses it.
Tracking a native chat does not transfer its machine lifecycle from bb.

Work still running counts, background jobs included. A chat whose turn has
ended while work it started still runs (a background command, a bb
workflow, background agents, a child chat working elsewhere) keeps its
sandbox on: the idle stop waits, **Make room at your sandbox limit** picks
another sandbox, and a task chat's turn stays open while its workflow
runs. Every chat on the machine counts, not only the task's. A headless
task whose agent has finished counts too while processes it left are
still computing (`boat ps`: the same program busy in two readings a few
minutes apart; after a first one, the idle stop waits for the second, and
making room leaves it alone either way). boat's, bb's and the system's
own processes there never count. Background work keeps a sandbox on for
12 hours at most.

Every background command counts, whatever it does or how it's described:
a dev server or a watcher left running in the background keeps its sandbox
on too, up to those 12 hours. Stop one when it's no longer needed, or start
servers detached, as the briefs ask; a detached server keeps its sandbox on
only while its preview is live, under the [preview rules](#previews).

boat's own auto-stop (**Hard stop after**, within your plan's cap) only
sees boat's headless agents at work, not a chat's. While a turn runs in a
task chat, or in any chat on a boat.dev sandbox (a cloud orchestrator, a chat
you started there), or background work runs there, the plugin moves that
stop out shortly before it comes, by up to Hard stop after (within the
cap). The task's history says "Kept the sandbox on while the agent works",
once a turn. A sandbox with nothing running is never kept on: it stops
when idle, as above. Waiting isn't working either: a chat waiting for a
slot, for a retry after a usage limit, for its machine, or on you (after
one more extend) lets bb suspend the machine, and your next message
resumes it. A turn is kept on for 12 hours at most. When the plugin isn't
keeping a sandbox on, it has bb suspend the machine before boat's stop
comes (a live preview goes then too), so bb knows and resumes it on the
next message. It never suspends a machine while something else works in
its sandbox (a headless agent, a ship), or one bb has just lost the
connection to (bb restarting its daemon there).

### The watchdog

A plain check from the bb machine, no AI, about once a minute (every 30
seconds while a task runs, and at once when a message is queued for a
machine that's offline):

- **A stop behind bb's back.** When boat stops a chat's sandbox itself
  (its auto-stop, a crash, the boat.dev dashboard), bb would keep the
  machine as running and queue every message as "Waiting for … to be
  ready". The plugin suspends the machine through bb to match, so the next
  message resumes it.
- **Messages waiting on a stopped machine.** A suspended machine with a
  message waiting for it is resumed once the message has waited about a
  minute, if bb hasn't resumed it already. Messages held for later on purpose (a retry at a usage
  limit's reset, a slot under bb's limits) don't count. Each resume takes one
  of the account's wakes. One that fails is tried again 3, 6, 12 … minutes
  later, at most an hour apart, until the machine is back, and a machine that
  keeps failing never holds the others.
- **One `[boat] Watchdog:` message per incident** to the task's
  orchestrator, with what happened and what the plugin did:
  - a task's or orchestrator's sandbox stopped while background work was
    running (and what ran), a headless task's included: one whose
    finished agent left processes computing;
  - a chat's messages waited more than 3 minutes on a stopped or
    disconnected machine (10 while bb is resuming it), and whether the
    plugin resumed it. An orchestrator whose own messages are stuck can't
    read a message: you get a phone or desktop notice instead;
  - a running turn showed no new transcript activity for 30 minutes (it
    may be stuck; the plugin leaves it running).

  Nothing for a normal stop (the idle stop after a finished turn with
  nothing in the background).
  Each incident goes out once, even across restarts, and waits while an
  orchestrator is handed over to its successor.
- **The worker hears about it.** After a stop that cut off background
  work, the worker's next message, however it arrives, starts with a short
  note: when it stopped, that its background jobs and `/tmp` were lost,
  and to rerun what it still needs now. The plugin's own follow-ups carry
  it in their text. A message you or the orchestrator type in the task
  chat gets it as a note for the agent in front of it; a message going
  straight to the worker waits 10 seconds once for that. Each stop gets
  its own note, so a second interruption is told too. After a stop at
  the 12-hour limit, the note says the job may have been stuck instead.

### Waking sandboxes gently

boat.dev restores a woken sandbox's disk lazily, from its storage. Waking
many at once (a usage limit's reset retrying every chat that stopped at
it) can overload that storage, so the plugin wakes sandboxes gently:

- **At most 2 wakes a minute** for the whole account, whoever asks: bb
  resuming a machine, the watchdog, a follow-up, a preview's wake, a start,
  Resume in Sandboxes. A third waits for its slot, up to 2 minutes; past
  that it fails at once, saying when the plugin wakes it itself. After a
  wake fails, the next one waits 30 seconds, doubling up to 10 minutes.
- **Login message scripts off.** Before bb is set up over `boat ssh`, the
  plugin turns off Ubuntu's login message scripts (`/etc/update-motd.d`)
  over boat's exec API, once per sandbox. Right after a wake, one of them
  can hang on a file that isn't restored yet, and SSH sessions then never
  start. Only the folder changes: its scripts lose their execute bit, and
  links in it (such as `50-landscape-sysinfo`) get a `.disabled` suffix,
  so the files they point to are left alone.
- **A failed wake in plain words.** The plugin looks at the sandbox over
  boat's exec API (no SSH): files that fail with "Input/output error",
  lazyfs's `HYDRATOR FAILED` or "hydration in progress" in the journal,
  processes stuck reading from the disk (`fuse_*`), hung login scripts.
  bb's machine card and the sandbox's tasks then say what's going on, for
  example "boat.dev is still restoring this sandbox's disk (its storage is
  returning errors). Harbormaster will retry at 01:52 UTC; pressing Resume earlier
  won't help."
- **Harbormaster retries later.** For a disk still being restored, a restore boat
  refused ("Please reduce your request rate") or an SSH session that never
  starts, the plugin wakes the machine again itself after 2, 4, 8 and 16
  minutes, and refuses earlier resumes without asking boat.dev. After 5
  failures it stops and puts it under Needs you for the orchestrator,
  with the sandbox and boat.dev's error. `bb boat sandbox resume <id>`
  tries again at once.
- **bb's daemon broken by an update.** An `npm install` left as a zombie,
  a missing `npm/bin/bb-app`, or a module it can't load (a unit only
  "deactivating" isn't enough, and a read still waiting on the disk comes
  first): the machine says so, and Needs you has the repair by hand
  (reinstall bb's downloaded package into a fresh folder, swap it in,
  restart this machine's own daemon unit).
- **Too large for its size.** boat refuses to start a sandbox whose data
  doesn't fit its size ("does not fit any available 'small' machine").
  The machine says so in plain words, and Needs you has the way back by
  hand: one start on Large (`boat resume <id> --type large`), then
  `boat exec <id> --timeout 900 -- sudo fstrim -av` and
  `boat exec <id> -- sudo -n docker image prune -f` (dangling images only),
  `boat stop <id>`, and `boat resume <id> --type <its size>`. If that last
  resume still fails, removing every image no container uses
  (`docker image prune -af`) is the optional extra step. The plugin never
  does this itself, since a larger size costs more, and it doesn't retry
  or hold resumes for it. A move to a smaller size that boat refuses this
  way isn't asked about: the move says so and goes back to the old size.
- **Off a node that keeps failing.** Once the plugin itself has seen the
  same hydrator failure at least 3 times over more than 15 minutes (on
  wakes, or on stops boat refused), it moves the sandbox to a new node.
  lazyfs's own attempt count doesn't count: an outage across boat.dev
  shows high counts everywhere.
  - First it checks that nothing there could be lost: no task or chat
    mid-turn or with background work running, and every git checkout in
    the sandbox has no unpushed commits on any branch, no changes (untracked
    files included) and no stashes.
  - It also checks the snapshot with a short-lived test fork (never
    snapshotted, deleted right after). A fork that can't tell is tried
    again once; then, like any unsafe case, it goes under Needs you with
    the commands and the time of the last completed snapshot. If the fork
    can't read the files either, the snapshot itself is the problem.
  - Then a plain `boat stop`, which takes a fresh snapshot. The plugin
    follows that stop (`boat stop --status`, never a second stop) and uses
    `boat stop --force`, which keeps only the last completed snapshot, only
    once boat refuses the stop (its error, a failing status, or the sandbox
    staying up). Right before forcing it checks again that nothing there
    would be lost, since the sandbox stayed up meanwhile. A stop still
    pending after 20 minutes goes under Needs you. Then a resume puts it on
    a new node. Files git ignores (a local `.env`, build output) written
    since the last snapshot aren't kept; the messages say so.
  - While a move is under way, the plugin sends no work to that sandbox
    (follow-ups, starts, previews, ships wait, saying why).
- **Freed disk space trimmed before a stop.** boat's snapshot counts the
  disk blocks deleted files freed until they're trimmed, so a sandbox can
  outgrow its size while `df` shows far less in use. Before every stop the
  plugin makes on purpose (bb suspending a boat.dev machine, the idle stop,
  making room, Stop in Sandboxes, a preview's stop, a resize), it runs
  `sudo -n fstrim -av` there over boat's exec API, only while the sandbox
  runs. It takes at most a minute (20 seconds when it makes room for new
  work, since starts wait for it) and never fails the stop; bb's debug log
  has the amount trimmed.
- **Suspending follows boat's stop.** boat usually answers a stop with
  "pending" while it takes the final snapshot; a suspend follows it (its
  status) for up to 90 seconds and counts as done, unless boat refuses it.
- **Teardown backs off too.** After boat.dev fails to stop or delete a
  sandbox, bb's retries in between fail at once, without asking boat.dev
  again (30 seconds, doubling up to 15 minutes).
- **bb's files read first.** Right after a wake, before bb starts there,
  the plugin reads through bb's data dir (`~/.bb-machines/<server>`) and
  the node bb runs on (`~/.nvm/versions/node/<version>`), gently (nice,
  ionice, one file at a time), so boat.dev restores them before bb needs
  them. Nothing else is read. It stops after 60 seconds or 1.5 GiB, and
  never holds up the wake longer than that, whatever the disk does.
- **bb updated safely.** bb's service on a sandbox updates itself in place
  when the bb server is newer, and on a disk still being restored that
  `npm install` can hang for good, or stop half way and leave bb unable to
  start (`MODULE_NOT_FOUND`). Before bb's setup on each resume, the plugin
  compares the installed bb with the server's version. When they differ
  and the server's build is already downloaded on the sandbox (bb's
  service left it in `host-package-download`), or when the install is
  broken, it installs that build into a fresh folder next to the old one
  (its own npm cache in `/tmp`, at most 5 minutes), checks it and swaps it
  in, keeping the old one as `npm.old-<version>-<time>`, then starts bb's
  service again; bb's setup then finds the same build and doesn't install
  it again. If anything fails, bb's service starts again, the sandbox's
  tasks hear why and what became of the old bb (kept as it was, or, when it
  isn't complete any more, moved aside so bb's setup installs it again),
  bb's own setup goes ahead, and the plugin tries again after 30 minutes
  (doubling up to 6 hours).
- **From the npm registry without a download.** When the sandbox has no
  download of the server's version (none, one that can't be read, or
  another version), the plugin installs `bb-app` at exactly the server's
  version from the npm registry (registry.npmjs.org, never `latest`) the
  same way, as it was done by hand. It fetches it with `npm pack` before
  bb's service stops, so a version the registry doesn't have, a registry it
  can't reach or a timeout leaves bb running as it was; the tasks hear why,
  with the same backoff. It doesn't write bb's digest
  (`host-artifact.sha256`): that's the hash of the server's own build, and
  the file stays as it was. So bb's setup, right after, installs the
  server's own build over it in place, unless that build is the one the
  digest already names; that install only reads files the plugin has just
  written. A broken install the registry couldn't replace is moved aside
  first, as before, so bb installs into an empty folder. The prefetch and
  the fetch take a while, and bb may repair or update its install
  meanwhile, so nothing is stopped or moved on the first look: right before
  bb's service stops, the plugin reads the install again. When it's the
  server's version by then, nothing is stopped or installed; when it's
  complete, that's what a failed install keeps and starts again. A broken
  install goes aside only when a new look, and a last check right before
  the stop, still find it broken; bb's own update running then is waited
  for and never stopped. When the server's
  version is unknown, bb's own update runs.
- **bb's own update is never stopped half way.** When bb's service is
  updating itself right now (an `npm install` into its folder, in any
  state), the plugin waits for it to finish, looking again every 10
  seconds for up to 3 minutes, and then decides; still running after that,
  it's left to the plugin's wake retries. The install checks once more
  right before it stops bb's service.
- **A hung update isn't fought.** When bb's own update already hangs
  there, the plugin stops nothing and installs nothing, and bb's setup
  doesn't run into it. A zombie `npm install` (seen twice, 5 seconds apart)
  only goes with a VM restart: that's the broken daemon above, with its
  repair under Needs you. An `npm install` whose read of the disk made no
  progress for 2 minutes, or bb's service stuck stopping, waits on boat.dev:
  the plugin's own retries take it, as for a disk still being restored.
- **Usage limit resets, paced.** At a limit's reset, bb's provider retry
  retries every chat the limit stopped within the same minute. A retry
  that would wake a boat.dev sandbox now waits for its machine's slot, 30
  seconds after the one before (2 a minute, the wake pace, and never
  during the hold after a wake the paid resume made failed), with the time on the
  queued message; every retry for the same machine goes in its slot. bb
  still owns and sends the retry. On bb 0.49, which
  asks the sending plugin first (`provider-retry.v1.consent`), the plugin
  declines usage-limit retries of the chats it runs (task chats, reviews,
  orchestrators) and queues each stopped turn again itself for the reset,
  once; the next stop of the same chat is provider retry's again. That
  queued retry is an ordinary retry row, so anything that continues a
  stopped chat earlier sees it as the chat's one pending retry. Overloads
  and server errors are always left to bb. bb 0.50 no longer asks, so there
  only the pacing applies.

### Waking a stuck sandbox

A chat or task stuck on **Machine is paused** or **resuming** comes back
with one command: `bb boat sandbox wake <id>`, with the sandbox's id, a
task's or a chat's (orchestrators have it as the `boat_wake` tool). It uses
the pieces above, in the order that worked by hand:

1. A stopped sandbox is resumed with a wake slot, within the boat start
   limit. When no included start is left it says so; a paid extra start needs
   `--allow-paid-start`, and the plugin never turns paid extra starts on.
   Limits that don't show a start is included (unreadable, or partial with
   paid extra starts not known to be off) count as possibly paid.
2. It waits until boat's exec answers, then looks at the disk, the SSH login
   and bb's install there. A read waiting on the disk is waited for first, up
   to 2 minutes.
3. A disk that's unreadable, reads still stuck after that wait, an exec that
   never answers, or an `npm install` zombie: it stops the sandbox and starts
   it again, boat.dev's fix for a stuck sandbox. That's a plain stop first,
   followed by its status (never a second stop). `--force` comes only as for a
   move to a new node: nothing there could be lost, and a test fork of the
   snapshot reads fine on another node. Never under a running turn: a
   headless agent, or a chat on a machine that's connected or that the plugin
   can't read. Otherwise it stops with the facts and the commands. Still
   unreadable after that: Needs you.
4. Login message scripts off. When bb has the machine suspended, only `bb
   machine resume` (bb's own resume updates bb safely and starts it). When it's
   disconnected but not suspended, bb's safe update if it's older than the
   server or broken, and bb's service restarted. Then a wait until it
   connects. Without bb's download on the sandbox, that update installs the
   server's version from the npm registry.
5. The chat: a pending provider retry is sent now, a failed turn is retried
   (not one stopped at a usage limit), and a queue that's already sending is
   left alone.

`--dry-run` only looks and prints the plan, `--json` gives the report. When it
stops for safety it exits 1 with "Needs you" and the commands to run.

Work that's over isn't woken for. A chat whose Harbormaster task is cancelled or
closed is never retried. A sandbox whose tasks are all cancelled or closed, a
closed task, or a closed task's chat isn't woken unless you add
`--force-wake`. Before a wake brings a machine back, the chats of cancelled
or closed tasks on it lose their pending provider retry (like `bb
provider-retry cancel`); their other queued messages are left alone and
listed, to cancel in bb if they're stale. A retry that can't be cancelled
stops the wake first. A bb machine the plugin couldn't look up counts as one that
may be running chats: nothing is stopped there, and the wake ends with Needs
you. A sandbox a cut-off wake left stopped is started again for a day; after
that, every task that ran there, closed ones included, gets a note instead.

One wake per sandbox runs at a time (a second one shows the first one's
progress), for about 25 minutes; no stop goes out without time left to
start the sandbox again. The command waits up to 90 seconds, then the wake
goes on in the plugin: `bb boat sandbox wake <id> --status` shows it, and the
chat that asked gets a `[boat]` message when it's done. A wake cut off
between its stop and its start (a reload) leaves a note in the plugin's
storage, and the next check starts the sandbox again.

![A task chat: the worker's brief and progress, its parent orchestrator, and the boat sandbox it runs on](screenshots/worker-chat.png)

## How work lands: pull requests, or ship after approval

Each project picks one (Settings → Plugins → Harbormaster → Projects →
<project> → Delivery, or `bb boat project set <id> --delivery pr|push`):

- **Draft pull requests** (default): the agent pushes its own branch and
  opens a draft pull request against the base branch. You merge it on
  GitHub.
- **Ship to the base branch after I approve:** the agent only commits, in
  its sandbox. A git hook refuses its pushes to GitHub, so nothing gets
  there until you approve. Reviews run in the task's sandbox, where the commits
  are. Then you ship:
  - **Ship** on the task's page, card or task chat header opens a confirmation
    in the task chat (or the chat that started it). Check the recorded review
    and measured commit count, then choose **Ship to main** or **Not yet**.
    A note never grants approval. **Not now** cancels without shipping.
    If the work changes while the form waits, request a fresh confirmation.
    Uncommitted changes must be committed before the form can open.
  - Or tell the orchestrator in its chat; it calls `boat_ship`. The plugin
    only ships from the task's own orchestrator chat, after the latest turn
    was reported there and you wrote in that chat since. An agent claiming
    you approved isn't enough, and neither is a message relayed from another
    chat. With Team on, the orchestrator can instead raise an Approve ask
    for the task: one tap and its confirm step in your tray let it ship
    once, without your typing in its chat.
  - The plugin rebases the commits onto the latest base branch and pushes.
    It never forces. Uncommitted changes, files the agent never added, or
    conflicts stop it before anything is pushed. Then the task closes and
    its sandbox is deleted, unless another open task (its review, say)
    still uses it; the message after Ship or Close names that task.
  - A conflict names its files and the commits on the base branch that
    changed them (and the task that shipped one, when it was one of yours).
    The task's agent rebases and resolves it in a follow-up. That changes
    the work you approved, so you approve again: after that turn, the
    task's page and the orchestrator's notice show **What changed since you
    approved** (`git range-diff` of the commits you approved and the new
    ones, or the changed files where that doesn't work). Until you write in
    the orchestrator's chat again (or approve a new Team ask), its
    `boat_ship` is refused and says why.
  - Until it ships, the sandbox holds the only copy. Closing or cancelling
    such a task asks you to discard the work, and `bb boat sandbox delete`
    refuses. A task with nothing to ship closes like any other. boat deletes stopped sandboxes after 14 days, so after 10 days
    you get a Needs-you question.
- **Ships automatically after independent review:** approve once per
  project instead of per item. Turn it on by sending "Turn on auto-ship" in the
  project's orchestrator chat, as a message of its own; the orchestrator
  calls `boat_delivery_policy` with it. There's no settings switch for it
  (bb can't tell a tap in its app from an agent using its CLI). The whole
  message has to be the command, so "Explain how to turn on auto-ship", a
  question, a maybe, a negation, a quoted or relayed message never counts,
  and neither does one sent through bb's CLI; each message of yours counts
  once, and one written before the last Pause never counts. It starts after 30 seconds, with
  Cancel, and your devices get "Auto-ship turned on for <project>". The
  project keeps landing as before (commits, or pull requests), and then:
  - `boat_ship` ships the commits, or merges the pull request, without
    asking you, only when a separate review task approved the exact head,
    the base hasn't moved (in the task's own repo and any repo it changed;
    a second repo it didn't touch pushes nothing, so its base may move on,
    and the ship's entry says so; ships with your OK or a Team grant work
    the same way), and the checks passed on that head: GitHub's
    checks for pull requests; otherwise Harbormaster runs, in each repo,
    the project's own checks for that repo if you set them (below), else
    `npm test` (and `typecheck` and `build` when the approved commit's
    package.json has them), itself in the sandbox at that commit. A repo
    whose approved commit and base have no package.json, and no checks of
    the project's, runs none, and the audit says "no checks defined for
    <repo>"; deleting package.json doesn't skip them ("package.json
    removed; checks can't be skipped by deleting it"), and a ship needs at
    least one repo with checks. It stops if the checkout
    isn't exactly that commit before any of them, whatever the
    checkout's git config, index or object store says (against a fresh index built from
    that commit: every file of the commit is compared byte for byte and by
    its exec bit, so an edit hidden from git status counts, and no file
    that isn't in the commit may be there; a file the commit's own
    `.gitattributes` give other line endings on checkout, like a `.bat`
    file with CRLF, counts when it's exactly what git's checkout writes). After a rebase or new commits, a new approving
    review is enough. Each ship waits 30 seconds first, then pushes
    exactly the reviewed commit. The checks can take a while, so
    `boat_ship` answers at once ("Ship started: checks running") and the
    orchestrator hears the outcome in its chat when it's done; one that
    didn't ship shows in Your move too. Every other ship works the same
    way (your OK in chat, a Team grant with its hold, your OK in the
    chief's chat). Shipping a task that's already on
    its way says so instead of starting again, and a ship a restart cut
    off is reported as interrupted, to ship again.
  - It never goes past branch protection or required reviews, never
    force-pushes or deletes a branch, and only touches the project's base
    branch and repos. Changing the project's repos, base branches or
    checks turns it off. Discards, paid starts, Frontier at max effort and XLarge
    sandboxes still ask you. A ship by hand needs your own message in the
    chat to be the command to ship it: "Ship it", or "Ship <task id>" once
    other work was reported since.
  - When package.json's scripts aren't the project's real gates, the
    project can have checks of its own, which ships Harbormaster checks
    itself run instead, in order, with bash in the approved checkout of the
    repo each names. Anyone proposes them, an agent included: `bb boat
    project set web-app --check unit="pnpm test:unit" --check lint="pnpm
    lint"` runs them in the project's first repo, `--check
    lint@acme/api="make lint"` in another of its repos (`--check none`:
    back to package.json's). A repo they don't name runs package.json's
    (none without one). You see the proposal's id, exact commands and
    repos in Your move and the chief's tray, and apply them by telling the
    chief "Approve checks c_3f9a2b" (its id; a project's name alone
    doesn't; the same commands in another repo have another id).
    Nothing changes before; any change sends "Checks changed for <project>"
    (SECURITY.md has the details).
  - Before a repo's checks, Harbormaster installs its dependencies with the
    lockfile frozen, so a sandbox whose node_modules came from an older
    snapshot doesn't fail them: `pnpm install --frozen-lockfile`, `npm ci`,
    `yarn install --immutable` (`--frozen-lockfile` for Yarn 1) or `bun
    install --frozen-lockfile`, picked from the lockfile, at the version
    package.json's `packageManager` pins (through corepack). By default it
    installs before every check run (`always`), so stale node_modules never
    get through and a dependency added to package.json alone fails as out
    of date. `bb boat project set web-app --install frozen` opts into a
    faster mode with known limits: it installs only when a lockfile,
    package.json (any of them), package manager settings file or patch,
    node or the manager changed since the sandbox's last install, something
    else installed into node_modules since, or node_modules is missing (and
    every time where it can't follow what the install reads: a link among
    those files, a dependency or workspace with a path, the repo's own
    install scripts); it can't see what a dependency's own install script
    reads. `--install off` never installs (`bb boat project list` shows
    the setting). A repo without a lockfile or
    package.json skips it. The ship's audit entry and the task's history
    say what ran or why it was skipped, and how long it took. An install
    that fails refuses the ship with that reason ("dependency install
    failed (pnpm install --frozen-lockfile): lockfile is out of date with
    package.json"), not as a failing test, and so does one that changes the
    checkout; the ship still pushes exactly the reviewed commit.
  - **Pause**, **Turn off** and **Pause all auto-ships** in Delivery stop
    it at once, even a ship running its checks or in its 30 seconds; say
    "stop auto-ship" in the chat to turn it off. To resume, send "Resume auto-ship"
    in the chat. Today's Your move shows each automatic ship as
    "Shipped automatically: <title>" with **Undo** (a revert commit, or a
    revert pull request; never forced) and **Auto-ship settings**, and
    each failure as "Auto-ship failed: <title>". It asks you nothing
    else about shipping in that project.

## Reviews

**Request review** (on a task's page, in a task chat's header, or
`bb boat task review <id>`) starts an independent review in a fresh context.
With both agents it runs on the other one: **Agent for reviews** (Codex by
default), or the other agent when the task already ran on that one. With one
agent, the same agent reviews. The review reports a verdict and its
findings; send them back with a follow-up.

An approving review stays valid while the commits it approved are still
the task's commits. A follow-up turn that leaves them as they were in every
repo the task touches (it answered a question, uploaded screenshots) keeps
the approval, so the work doesn't need another review. A turn that moves
the head in any of them (a new commit, an amend, a rebase), or whose
commits can't be read when it ends, shows "Changed since the last review".
While a turn runs (a follow-up, someone writing in the worker chat), the
approval can't be used: nothing ships on it until the turn ends with the
approved commits unchanged. A ship already on its way stops if a turn
starts before its push, and a task chat's ship pushes only after a fresh
reading that its chat is idle. Every ship still checks the head right
before its push.

A running chat-backed review nests under the task it reviews. After a
verdict lands, that review chat is archived and its result stays in the
task's live review card and Reviews tab. Headless reviews remain available
through the recorded report.

![A Codex review of a task Claude built: the verdict and its notes](screenshots/review.png)

## Live cards and notifications

Assistant messages can include Harbormaster's directive markers to show live task
lists, task chips, review verdicts, ready results, decisions and problems.
The plugin reads their current data; the marker does not turn an assistant's
claim into approval or a verified check.

Decision cards keep the message box free. **Go with …** queues the selected
answer with a short **Undo** window before dispatch. **Answer in your own
words** fills the composer so you can add context. Shipping uses its separate
in-thread confirmation because it changes the base branch irreversibly.

Status words are **Working**, **Review**, **Ready** and **Shipped**, with
**Needs you** and **Broken** for interruptions. An idle stop and waiting for
a usage reset are neutral. With **Notify my devices** enabled, push defaults
to needs-you and ready work. Progress is a separate working opt-in, off by
default. Tapping the notification opens the chat;
it does not approve shipping or answer a decision.

## Current limits

- Native starting tracks the chat bb already provisions, preserving its
  selected provider and core-owned machine lifecycle. It does not create a
  second worker. Checkout branch facts may be unknown, so adopted native
  records do not offer direct shipping.
- Headless execution remains a fallback. There is no passive chat
  create/append integration that guarantees every headless task has a
  populated native chat transcript.
- The Task panel's width, icon-only native tab strip, header button styling
  and additive Parent context item are controlled by bb.
- Digest and handoff renderers are not an automatic last-seen digest or a
  guaranteed handoff summary for every switch.
- Usage comes from bounded boat.dev readings; task costs on shared sandboxes
  cannot be attributed perfectly. Memory charts show measured samples only.
- Native cold starts wait when usage is exhausted or cannot be verified.
  bb's explicit **Send now** overrides dispatch hooks and may use paid extra
  usage; it is separate from Harbormaster's guarded delegated paid-start confirmation.
- The automated test suite uses a fake CLI, not a real paid sandbox run.

## Protected branches

Delegated tasks never push to `main`, `master`, the task's base branch, the base
branch any of your projects uses for that repo, a project's protected
branches, or the branches in **Extra protected branches** (Advanced). The
plugin refuses delegated tasks that point at one, and a git pre-push hook
in plugin-prepared task checkouts enforces it. Native chats retain bb's own
checkout behavior; registering one does not retrofit that hook. Pushes to a folder inside the sandbox (say, a
temporary remote your repo's own tests create) are let through: they can't
reach GitHub.

The hook is a guard for well-behaved agents, not a security boundary. For
hard enforcement, protect your base branches on GitHub.

## Previews

Agents leave a preview running when their change shows in a browser, and
report it in their report block:
`PREVIEW: port=4321 path=/settings cmd="npm run dev -- --host 0.0.0.0 --port 4321"`.

- The plugin runs `boat host <sandbox> <port> --private` and keeps the link,
  port, page and command. Private links carry a token (`?_token=…`): the
  first visit sets a cookie and opens the page, so the link works in any
  browser. Nobody without the link gets in.
- Previews show as **live**, **sleeping** (the sandbox stopped, or the
  server isn't running) or **expired** (the sandbox is gone), with the time
  left before auto-stop. The Cloud agents page lists live and sleeping
  ones; expired ones stay on their task's page.
- **Wake** resumes the sandbox, restarts the stored command, hosts the port
  again (same link) and opens it. **Extend** keeps the sandbox on 2 more
  hours (at most your plan's auto-stop cap). **Stop** stops the sandbox.
- A sandbox with a live preview whose task waits on you isn't stopped as
  idle, and it's the last one stopped to make room.
- `bb boat preview list | wake | extend | stop`, and `boat_preview` for
  orchestrators.

## Sandbox sizes and memory

Sandboxes come in four sizes: Small (2 vCPU, 4 GB), Default (4 vCPU, 8 GB),
Large (8 vCPU, 16 GB) and XLarge (16 vCPU, 32 GB). What each costs, and
which the trial allows, is under [Costs](../README.md#costs). Size pickers
grey out the sizes your boat plan doesn't include, with boat's reason.

- **Which size a delegated task's sandbox gets:** its `--type`, else its project's **Sandbox size**,
  else the **Default sandbox size** setting. The project is the task's own,
  or the one whose main repo the task works on. Reviews in a new sandbox
  use the project's size too, and at least the size of the task they
  review (as boat reports it; XLarge only with your OK).
  - A size picked for a task that your plan doesn't include is refused
    before anything starts. A project size it doesn't include falls back to
    the setting (or a smaller size the plan has), the task's history says
    so. Native starts instead use the boat.dev size chip in bb's composer.
  - Set a project's size in Cloud agents → Projects → **Sandbox size** ("Same
    as the setting" is the default), or:
    ```sh
    bb boat project set web-app --size large     # none: back to the setting
    ```
    `bb boat project list` shows it ("large sandboxes"), and backups
    include it.
- **Agents know their size.** Every task's first prompt, review prompt and
  handover says the sandbox's size, CPUs and memory (read inside the
  sandbox, new or reused), that other processes share it (other tasks'
  checkouts, preview servers, and in a task chat bb itself), and to run
  heavy test suites one at a time, not all at once. After the sandbox
  moves to another size, the next follow-up says the new one.
- **Out of memory.** When a turn fails, is cut off, ends without a new
  message or stops though nobody interrupted it, the plugin checks the
  sandbox for out-of-memory kills during that turn: the kernel's log, and
  its count of such kills. The check runs in the background with a short
  time limit, and never starts a stopped sandbox.
  - When the kills ended the turn, the task's error says so first, for
    example "The sandbox ran out of memory: the system stopped a 1.4 GB
    process in the task chat (MainThread). That restarted bb on the sandbox
    and ended the chat's turn. Run fewer tests at once, or continue on a
    larger sandbox." The original error stays below it (**Original error**
    on the task page). Otherwise the original error comes first, and the
    out-of-memory line follows it.
  - The history lists what was stopped. `bb boat task show` shows the
    sandbox's size and the command to continue on the next size, and the
    orchestrator's `[boat]` notice says what to do.
  - When the kernel's log can't be read, a higher count only means the
    sandbox may have run out of memory: the history and the notice say
    that, and the error stays as it was.
  - These facts are read inside the sandbox, where the agent has full
    access: treat them as a strong hint, not proof. They never move a
    sandbox on their own.
- **Continue on a larger sandbox.** After an out-of-memory failure, the
  task page offers **Continue on a larger sandbox…** and, for a project's
  task, **Use Large for Web app from now on** (the next size up; XLarge
  asks first). Between turns, **Change size…** next to the sandbox in the
  task's details moves it to any size.
  - The dialog preselects the next size up your plan has (after running out
    of memory only), says what the size costs next to the current one, and
    warns when other open tasks share the sandbox (they move too), when
    previews stop (**Wake** starts them again), when a smaller size might
    not fit and when few boat starts are left. The message is prefilled,
    for example "Continue where you left off. The sandbox is now Large
    (8 vCPU, 16 GB). Run heavy test suites one at a time."; leave it empty
    to only change the size.
  - It's refused while a turn of any open task on that sandbox runs, and
    for sandboxes the plugin didn't create.
  - The move: the sandbox stops and resumes on the new size (one boat
    start; files stay, running processes stop). Once it's up (and, for task
    chats, bb has reconnected to it), every task on it gets a history line,
    and your message goes to the agent. If boat refuses the size (it won't
    shrink a sandbox whose data doesn't fit), the sandbox goes back to its
    old size. Either way the task stays usable, with a note on what
    happened.
  ```sh
  bb boat task followup t_1a2b3c4d --type large --message "Continue where you left off."
  bb boat sandbox resize bx_k3p9 --type large    # only the size
  ```
- **Orchestrators and agents.** Orchestrators move a sandbox with
  `boat_followup` and `sandbox_size`; `bb boat task followup --type` and
  `bb boat sandbox resize` from an agent's chat have the same limits.
  Without your OK they move it only one size up, only after its task's
  latest turn ran out of memory (or came near the limit on a measured
  turn), and never when another chat's tasks share it. Anything else needs
  your OK (`user_approved`, `--user-approved`).
- **XLarge always needs your OK:** a new XLarge sandbox
  (`--type xlarge`, `boat_dispatch` with `machine_type: "xlarge"`), a move
  to XLarge (from the command line too), and XLarge for a project set from
  an agent's chat. On the page, picking XLarge is the OK.
- **Measure instead of guess.** "Check this repo runs in a sandbox" (and
  the test task, or `bb boat task start --measure-memory`) samples the
  sandbox's memory in use every second during its first turn. The plugin measures it, not the agent (page cache doesn't
  count; swap does). The finished task shows the peak and a recommended
  size, for example "Peak memory: 6.1 of 8 GB. Recommended size: Large."
  The rule: the next size up when the peak reached 75% of the sandbox's
  memory or something was stopped for memory, else the same size (on
  XLarge: run fewer tests at once). A size your plan doesn't include says
  so. For a project's repo, **Use Large for Web app** sets the project's
  size; without a project, pick a size in the boat.dev chip for the next native
  time. When other tasks used the sandbox meanwhile, the page says part of
  the peak is theirs.

## Snapshots

- Start sandboxes from a saved snapshot: set it on a project, or pass
  `--snapshot <name>` to `bb boat task start` (`none` starts fresh).
- **Save as snapshot** on a finished "Check this repo runs in a sandbox"
  task, or `bb boat sandbox snapshot <id> <name>`, saves one;
  `bb boat sandbox snapshots` lists them with your plan's allowance.
- Sandboxes that run bb (task chats and cloud orchestrators) can't be
  saved: their disk holds bb's login.
- A missing snapshot, or a plan without snapshots, gets a plain message
  instead of boat's raw error.

## Installing bb on a sandbox

Task chats and cloud orchestrators use bb's machine installer. If npm cannot
fetch a dependency during the bb installation step, the plugin can retry the
same installer command on the same sandbox, without creating another task,
machine or agent turn. It makes at most three attempts, waiting 30 and 60
seconds between them, within bb's original setup deadline. Cancellation stops
the retries.

Recovery applies to npm `E404` for a public npm-registry tarball, `ETARGET`,
`ETIMEDOUT` and `ECONNRESET`. Authentication, integrity, permissions, disk,
engine and dependency-conflict failures are not retried. Neither are errors
after bb installation succeeds. If recovery runs out of attempts or time,
the task reports `bootstrap_retryable` and follows normal failed-setup cleanup;
check registry availability before starting it again. The agent did not start.

The plugin does not change bb's package artifact, dependency versions, npm
registry or installation scripts. A locked dependency graph or bundled bb
artifact must be supplied by bb itself; retries mitigate temporary registry
failures without providing that reproducibility guarantee.

## Environments, secrets and GitHub access

Tasks start in a **boat environment**: the repos it clones, the variables
and secret files it injects, and whether your GitHub and AI logins go in.
Empty **boat.dev environment** uses your boat default; a project can pick its
own.

- **Create one and add secrets** on the boat.dev dashboard, or with the boat
  CLI: `boat env new web`, then `boat env set-var web KEY` (the value comes
  from stdin, so it stays out of your shell history), and
  `boat env set-file web .env.local --from ./my.env` for files. Running
  sandboxes keep the old version until `boat env upgrade web`.
- **"Safe for third parties"** hides your agent logins and GitHub from
  sandboxes. While it's on, the setup check fails and tasks don't start;
  turn it off on boat.dev → Environment or with
  `boat env set <name> --safe-for-third-parties false`.
- **Secrets by name only.** The plugin shows an environment's secret names
  (project settings, `bb boat status`). It drops the values as soon as it
  reads `boat env info`, so it never puts them in the UI, the logs or a
  chat. Agents can still read them in their sandbox: that's what the
  environment is for.
- **boat credentials and AI keys.** An environment can pass boat
  credentials (the boat CLI's login, for your whole account) into
  sandboxes: workers there could start, stop and delete any of your
  sandboxes. The plugin doesn't need them there. The setup checklist warns
  ("boat login in sandboxes") while an environment your workers use passes
  them; turn them off with `boat env set <name> --boat-credentials false`.
  A project's access line warns too. It also notes when real AI keys go in:
  the AI proxy (`boat ai proxy on`, a paid boat add-on: `boat ai proxy`
  shows the price) passes placeholders instead. When boat doesn't say
  whether an environment passes boat credentials, both say they couldn't
  tell. None of this stops a task. More in
  [SECURITY.md](../SECURITY.md#trust-model).
- **Repo access.** Before a task starts, the plugin asks GitHub from inside
  the sandbox what boat's login may do with each repo. No access stops the
  task with "Connect GitHub on boat.dev → Environment and give boat access
  to this repo". Read-only access is enough for reviews, not for tasks that
  push. The last result per repo shows in the project settings and
  `bb boat status`; the setup checklist shows the newest one.
- **Expired GitHub logins.** boat gives sandboxes a GitHub token that lasts
  about 8 hours, and puts a fresh one in only when a sandbox starts or
  resumes. (`boat env upgrade <name>` only moves sandboxes that are behind
  the environment's latest version, so it doesn't renew the login of one
  that's already on it.) Before a follow-up that needs GitHub (a push, a
  pull request) or a ship, the plugin checks the login. Before a ship's
  checks, it renews a login that ran out, or runs out within 45 minutes,
  with one stop and resume of the sandbox. A stop keeps the disk, so the
  approved commits come back as they were, and the ship still pushes
  exactly the approved head. It doesn't do this when another task is
  working there, when processes are still running in the sandbox (read
  after the disk trim, right before the stop; a reading that fails counts
  as busy), when the resume could be a paid extra start, or on a task
  chat's machine (bb stops those with its own steps after any check). In those cases, or when
  the login is still expired afterwards, the ship stops and names the
  sandbox and the fix: `bb boat sandbox stop <id>`, then
  `bb boat sandbox wake <id>`, then ship again. A push GitHub refuses
  because the login ran out says the same, and isn't retried.

## Screenshots and recordings

A task's sandbox is deleted when the task closes, so agents upload their
screenshots and recordings before they finish. This is off by default. Turn
it on in Settings → Advanced → **Screenshots and recordings**
(`evidenceUploader`):

- **Off** (empty, the default).
- **Built-in uploader** (`builtin`): the uploader that ships with the plugin
  (`assets/evidence-upload.mjs`). It has no dependencies, needs Node 20+ in
  the sandbox, and uploads to any S3-compatible bucket (Cloudflare R2, AWS
  S3, MinIO and others).
- **Your own script** (`owner/repo:path[@ref]`): fetched from GitHub with
  the bb machine's `gh` login. Pin it to a commit (`@<commit sha>`), so a
  later push to that repo can't change what runs in your sandboxes.

Every task sandbox then gets an `evidence-upload` command. Agents run
`evidence-upload <files or folders> --name <short label>`. It prints one
link per file, and they paste the links into their report (with an
`EVIDENCE:` line in the report block). `evidence-upload --link <key>` prints a
fresh link for a file already uploaded, and `--help` shows all options of
the built-in uploader.

The built-in uploader reads its configuration from environment variables.
Set them in your boat environment, never in the plugin settings:

| Variable | Needed | Meaning |
| --- | --- | --- |
| `EVIDENCE_BUCKET` | yes | Bucket name |
| `EVIDENCE_ACCESS_KEY_ID`, `EVIDENCE_SECRET_ACCESS_KEY` | yes | Keys with write access to the bucket. `EVIDENCE_R2_ACCESS_KEY_ID` / `EVIDENCE_R2_SECRET_ACCESS_KEY` and `AWS_ACCESS_KEY_ID` / `AWS_SECRET_ACCESS_KEY` work too |
| `EVIDENCE_ENDPOINT` or `CLOUDFLARE_ACCOUNT_ID` | for R2 and other S3 services | The S3 endpoint URL. With only `CLOUDFLARE_ACCOUNT_ID`, it's `https://<account id>.r2.cloudflarestorage.com`. Without either, AWS S3 (`https://s3.<region>.amazonaws.com`) |
| `EVIDENCE_REGION` | no | Default `auto` for R2, else `us-east-1` |
| `EVIDENCE_LINK_DAYS` | no | How long links work, 1–7 days (default 7) |

For example, for Cloudflare R2:

```sh
boat env set-var web EVIDENCE_BUCKET
boat env set-var web EVIDENCE_ACCESS_KEY_ID
boat env set-var web EVIDENCE_SECRET_ACCESS_KEY
boat env set-var web CLOUDFLARE_ACCOUNT_ID
bb boat config set evidenceUploader builtin
```

- Keep the bucket private. Links are presigned: anyone with a link can open
  that file until the link expires.
- The task history says which variables a sandbox is missing (names only).
  A failed install never stops a task; the agent then reports that uploads
  failed.
- When a report mentions screenshots or recordings without links, an
  orchestrator asks the agent to upload them before closing the task
  (`boat_followup` with `evidence_only`, or
  `bb boat task followup <id> --evidence-only`).
- `bb boat task show` lists every link a task's turns uploaded.

## Coding agents and usage limits

**Coding agents** is on Auto-detect by default: the plugin reads which
Claude and ChatGPT logins are connected in boat.dev for the environment new
sandboxes use. With one agent, every task and review runs on it (reviews
still run, in a fresh context), and switching agents is off. Pick by hand
(Claude and Codex, Only Claude, Only Codex) if bb's Account Pooler logs your
task chats in instead. When your choice disagrees with boat.dev, the setup
checklist warns and offers **Use Auto-detect**.

- **Don't start work on paid extra usage** (on by default): delegated new
  work is persisted when the current usage reading shows its selected agent
  at the configured limit. No task or sandbox is allocated
  while waiting. The queue survives reloads, and cancelled or stale source
  requests cannot start later. Chats already running carry on.
- A waiting request shows in its chat as a live card. Its reset time names
  the day unless it's later today or overnight (`starts Thu 1:00 am`).
  Opening the request from the Workbench sidebar or the new-thread summary
  opens that chat and scrolls to the card.
- A waiting request never starts a second task for work that started
  another way. A start that names it (`replaces` on `boat_dispatch`,
  `--replaces` on `bb boat task start`), or that has the same title and
  brief in the same chat, repository, base branch and parent, marks it
  started with the new task: its card reads `Started as t_… on Codex`. The
  overview's New task counts a waiting request in any chat. A start that
  only shares the title (or a lead's start that only shares the brief)
  holds the request instead: its card asks **Same work, cancel** or
  **Different work, keep queued**, and it starts nothing until then. When
  the queue starts a request itself, it checks again in the step that
  records the task, so a request consumed, held or cancelled meanwhile, or
  whose work a task in its chat already does, starts nothing. Reviews and
  other starts made outside the queue settle waiting requests the same
  way, and one whose waiting equivalent started while it got ready starts
  nothing: `Waiting request qs_… already started as t_…`.
- **Start now on paid usage…** opens an in-thread confirmation for one
  queued request. It defaults to Wait and rechecks the request, project,
  meaningful start policy and provider before insertion. Reset timestamp
  jitter and unrelated usage changes do not invalidate confirmation. It does
  not enable a global billing setting or approve other queued requests.
- For standalone Claude implementation/custom work, the same native form
  offers **Start and allow Claude continuation** as a separate choice. The
  owner permits future turns and bounded usage-limit recovery for that one
  request/task, staying on Claude even when Pooler extra-usage telemetry is
  missing, stale or rejected. Included allowance and billing remain under the
  upstream provider’s controls; actual billing/auth refusals stop recovery.
  Permission persists on the request/task and is visible in task detail/history.
  **Revoke Claude paid continuation** prevents future automatic resumes; closed
  tasks do not resume. Reviews and other work receive no permission. Existing
  **Start with Claude** receipts remain start-only. A previously confirmed
  waiting request can request a fresh native confirmation on its original
  card, retaining its queue identity and reserved task ID (see
  [recovering a confirmed request](settings.md#recovering-a-previously-confirmed-waiting-request)).
- Native cold starts use bb's own waiting message queue. Its explicit
  **Send now** action bypasses dispatch hooks by core design and may use
  paid extra usage. This native override is separate from the delegated
  paid-start form.

**Prefer Claude for design** is off by default. A task explicitly marked
**Design** can stay on Claude through usage pressure while other work uses
normal routing. This preference grants no paid permission; its chat shows the
provider preference and payment scope separately, with **Return to normal
routing** to clear that task’s preference and revoke its scoped approval.

With both agents:

- Delegated tasks start on **Agent for tasks** (Claude Code by default), and
  reviews run on **Agent for reviews** (Codex), so each change gets a
  second opinion from the other model.
- **When an agent hits its limit mid-task, continue with the other one** (on
  by default): the task carries on with the other agent in the same
  sandbox. A follow-up also goes to the other agent when the task's agent
  is at or above **Switch at** (90% by default) and the other has room; a
  review does when the agent picked for it is. The task history says so, for example "Claude is at 95% of its
  weekly limit; continued with Codex". When a task hits a limit mid-turn, the
  history entry and the `[boat]` notice say which window ran out and when it
  resets, for example "Codex reached its 5-hour limit (resets 18:40 UTC);
  continued on Claude. Its weekly limit isn't affected, so new tasks can still
  use Codex after the reset." Without a window from the provider they say
  "Codex hit a usage limit (window unknown)". This never happens when you or an
  orchestrator asked for a specific agent (by name, a model, or an effort
  level only one agent has), and steers stay with the running agent.
- **Claude ↔ Codex switching for orchestrators** (off by default) moves an
  orchestrator to the other agent near a limit. See
  [Orchestrators](orchestrators.md#claude--codex-switching).

Usage readings come from bb's Provider usage (the Account Pooler for the
agents it routes, else the Claude Code and Codex providers). Reading them
costs no tokens. When any chat on this bb fails on a usage limit, that agent
counts as full until the limit resets. `bb boat relay status` shows each
agent's usage.

**Settings › Usage limits**, at the top of Harbormaster's settings (and on the
mobile settings page), says which agent can run now, and why:

- One line on where new work goes, from the same checks a start makes:
  "Codex is at 99% · Claude is at its weekly limit · paid Claude attempts are
  authorized, so new work goes to Claude", or "Both are at their limits ·
  work waits until Thu 01:00". When chats that stopped at a limit continued
  on paid Claude in the last day, it adds how many: "· 3 stopped chats
  resumed on paid Claude".
- Each account in the Account Pooler, with a bar for every limit (model-only
  ones such as Fable are labelled; they don't stop the agent) and when it
  resets, in your local time. Claude accounts add their extra usage:
  available, blocked, off for this account, or unknown, with when the Pooler
  checked. Harbormaster never sees a money amount.
- A reading older than about ten minutes shows as stale. **Account Pooler
  off** and **Not routing Claude** are states of their own, with the reading
  from this computer's own login when there is one.
- **Refresh** asks the Pooler for new readings of each account it uses
  (only when you press it) and says in plain words which ones failed,
  including an account the Pooler no longer has.
  Accounts are managed in the Account Pooler's own settings; the section
  links there.

The usage numbers on the homepage, the thread's usage chip and a waiting
start's **Change in Settings › Usage limits** link open this section. Harbormaster
only reads from the Account Pooler: it never touches its logins or changes
its accounts or routing.

## Model presets

A task can run with a model preset: Light, Review, Build, Deep or Frontier
(`--tier` on the command line). The preset picks the model and effort for
the task's agent, and the plugin records preset, model, effort and the
reason on the task. Orchestrators always pick one. Edit the table in
Settings → Advanced → Model presets when model ids change.

Native starts keep the model and effort selected in bb's composer; they do
not replace that selection with a task preset.

| Preset | Claude | Codex | Use for |
| --- | --- | --- | --- |
| Light | claude-sonnet-5-5 · high | gpt-6.1-sol · medium | Mechanical or exactly specified work |
| Review | claude-opus-5-5 · high | gpt-6.1-sol · high | Reviews and audits; small fixes with a known cause |
| Build | claude-opus-5-5 · xhigh | gpt-6.1-sol · xhigh | Normal implementation and debugging |
| Deep | claude-opus-5-5 · ultracode | gpt-6.1-sol · ultra | Parallel exploration plus independent checking |
| Frontier | claude-fable-5-1 · xhigh | gpt-6-astra · xhigh | Only after Deep fell short |

- Without a preset, tasks use **Model for tasks** and reviews **Model for
  reviews** (Settings → Advanced); empty means the Build and Review presets.
- Tasks in boat can't use Ultracode or Ultra, so there Deep runs at max and
  the brief asks Claude to use helper agents.
- Model ids are bb's (`claude-opus-5-5`); tasks in boat get boat's
  (`opus-5-5`).
- Frontier at max, Ultracode or Ultra is refused unless you approved it
  (`--user-approved`).
- A follow-up keeps the task's preset.

## Commands

Everything is available as `bb boat …`, from any chat or terminal. Every
command has `--help`, and `--json` gives machine-readable output.

| Command | Purpose |
| --- | --- |
| `bb boat doctor` | Check the setup, with a fix for each problem; never starts a sandbox |
| `bb boat status` | Setup summary, plan limits, sandboxes, open tasks, repo access |
| `bb boat task start --test` | Start the test task: no repo, changes nothing |
| `bb boat task start --title … --brief …` | Start a task (`--repo`, `--project`, `--agent`, `--tier`, `--snapshot`, `--sandbox`, `--type`, `--chat` or `--headless` …) |
| `bb boat task continue-as-chat <id>` | Move a headless task into a task chat (repos the rules trust; others from the task's page) |
| `bb boat task review <id>` | Independent review of a task's work |
| `bb boat task followup <id> --message …` | Next turn (`--agent` switches agent, `--tier` changes preset, `--steer` redirects a running turn, `--type large` moves its sandbox to another size first) |
| `bb boat task show \| transcript \| list \| interrupt \| close` | Inspect and finish tasks |
| `bb boat task ship <id>` | Ship approved work (projects that ship after approval) |
| `bb boat task ready <id> --note …` | Put a task under Ready to review (what `boat_ready` does, for chats without tools) |
| `bb boat decision add \| list \| resolve` | Decisions only you can make, under Needs you (`boat_needs_you`, `boat_resolve`) |
| `bb boat task wait <id>…` | Block until tasks stop running; a last resort: ending the turn is better, the chat is told when a turn ends |
| `bb boat preview list \| wake \| extend \| stop` | Previews |
| `bb boat sandbox list \| new \| info \| stop \| resume \| resize \| delete \| exec` | Sandboxes (`resize <id> --type <size>` moves a task's sandbox to another size) |
| `bb boat sandbox wake <id>` | Bring a stuck sandbox and its chat back, from its sandbox, task or chat id ([Waking a stuck sandbox](#waking-a-stuck-sandbox); `--dry-run`, `--allow-paid-start`) |
| `bb boat sandbox snapshot \| snapshots` | Snapshots |
| `bb boat project list [--local] \| add \| set \| remove` | Projects (`--protected-branches`, `--instructions`, `--delivery`, `--workers`, `--size` …) |
| `bb boat config get [key] \| set <key> <value> \| reset <key>` | Every setting, wherever it's shown ([settings.md](settings.md)) |
| `bb boat config export \| import` | Back up and restore settings, projects, model presets and protocol |
| `bb boat orchestrator new \| on \| off \| list` | Orchestrators ([orchestrators.md](orchestrators.md)) |
| `bb boat protocol show \| path` | The orchestrator protocol |
| `bb boat relay status \| check \| switch` | Agent usage and Claude ↔ Codex switching |

Orchestrators get the same as agent tools (`boat_dispatch`, `boat_review`,
`boat_followup`, `boat_tasks`, `boat_ship` and others). The `boat` and
`boat-orchestrator` skills teach agents how to use them.

### Goal continuity during provider switches

At the usage cutoff, an active orchestrator receives one queued handoff request
instead of waiting indefinitely for its long-running goal to become idle. It
finishes its current turn; the plugin never interrupts that turn on an automatic
handoff timer. An explicit `[boat handoff ready]` note lets the plugin complete
the handoff promptly. At a hard limit it can use the saved goal, latest reply and
open tasks without inventing a handoff note.

Before stopping the source, the plugin reads its public native goal snapshot.
The successor receives its exact objective, status, restrictions and original
usage/budget figures in its kickoff and plugin metadata. Unreadable or oversized
native goal data defers handover rather than silently losing the goal. Paused,
completed and budget-limited goals are not automatically restarted. A cleared
native Codex goal is not resurrected from an older carried record.

On a provider without native goal controls, this is an explicit continuation
objective and plan, not a claim of native automatic goal scheduling. `boat_goal`
reads the carried record after compaction and records completion, a blocker or a
pause; active requires an explicit user request to resume. A missing record from
an older handoff can be recovered only from its recorded predecessor; `boat_protocol` includes it too. This tool does not create a goal, automatically resume a
paused one, control a native goal, or reset its token budget. A bounded budget
that cannot be accounted for across providers requires clarification.

Task handover and workspace chats follow the current core thread environment,
even if core replaced an earlier non-null environment ID. The task registry is
reconciled from that current attachment; the existing checkout is reused rather
than creating a new sandbox to evade an unavailable workspace.

A cancellation used as a recovery workaround can be reversed explicitly with
`bb boat task reopen <id> --user-approved`, only after the owner asks to resume.
It requires the original sandbox and an idle, unarchived chat workspace, restores
that task to idle, and starts no turn or new sandbox. It cannot recover a deleted
checkout or silently revive cancelled work. `bb boat goal <thread>` reads the
carried goal; `--source-thread` can recover a missing older snapshot only through
the recorded predecessor/successor link. `--status active` requires the owner's
explicit continuation request and cannot reset an exhausted token budget.
