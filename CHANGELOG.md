# Changelog

## Unreleased

- **Clear all in Cleanup: let go of every old "Ship or let go" card at once,
  with its work archived first.** The tray's Cleanup group gets **Clear
  all** beside its fold, in the heading that stays on screen. One confirm
  ("Let go of N old items? Their work is archived first, so nothing is
  lost.", **Let all go** or **Cancel**), then
  a toast with **Undo** for 10 seconds; nothing is let go before those 10
  seconds end. For each card, two at a time, Harbormaster wakes the task's
  stopped sandbox and archives its work as a private git bundle on your
  Mac, never pushed anywhere. Each repo fetches origin first (no origin,
  or no access, keeps the card). Then every local branch, tag and other
  ref, HEAD and each stash entry goes into the bundle, except what's on
  origin's branches as just fetched, and `git bundle verify` checks it in
  the sandbox. The bundle is copied into the plugin's data folder (only you
  can read it), where its size and SHA-256 must match and `git bundle
  list-heads` must show every ref at the same commit. A checkout with
  uncommitted or untracked files is kept: a bundle holds commits, never a
  working tree. Right before each let-go, the work is read again: the same
  sandbox, still clean, with the same refs, HEAD and stash entries. A commit
  or stash since is archived again first; a dirty tree or a new sandbox
  keeps the card. A card that's kept says why in fixed words, never with
  git's output, a URL or a token. Each archive goes into a manifest (task,
  repo, branch, head, every ref, the bundle's path and SHA-256, time), the
  task's history and the plugin log. Then the card is answered "Let it go"
  with your consent recorded ("Confirmed in bb"; it isn't retired), its
  task closes with its sandbox, as Close on the overview does, and its
  receipt says it ran ("ran 10:02 (by Harbormaster)"). Only cards in
  Cleanup count: a due card, a decision or anything else stays exactly as
  it was. Undo keeps every card not let go yet; bundles already made stay
  on your Mac, which is harmless. It's your tap only, proven by its message
  in Nora's chat (below): no RPC call alone, agent tool or CLI command can
  start it.

- **Fixed: a CLI call could confirm a Team ask as if you'd tapped it.** bb
  labels its app, its CLI and agents' shells the same to a plugin's UI
  handlers, so `bb plugin rpc call` could confirm an ask (making a ship
  grant, say) or answer one that takes effect at once, with your consent
  recorded. Now those taps in the tray, and Clear all, are proven by a
  message: the tray sends its words in Nora's chat through bb's own
  composer (`[team · tap] Confirm “Approve” on “…”. [/team]`), and the
  plugin accepts it only as your message from bb's app, with the one-time
  request it opened, once. A call without it changes nothing and says
  "Tap it in Nora's chat in bb". Where Nora's chat isn't on screen, these
  buttons say "Open Nora's chat to do this". Choosing an option that only
  opens its confirm, Not now and Confirm again work as before. The
  overview's Ship and Merge forms, Today's decision answers and the
  overview's Close don't have this proof yet (SECURITY.md).

- **A long Cleanup group no longer takes over the chat.** Opened, the tray
  in the chief's chat grew with every "Ship or let go of unshipped work"
  card in Cleanup, until its fold was out of reach and the one due card
  was buried. The open tray now takes half the chat pane at most and
  scrolls inside: due asks stay pinned at the top, under the tray's line,
  outside the part that scrolls (many due asks scroll on their own), and
  Cleanup's heading sticks to the top or bottom edge of that part, so its
  fold is always on screen and a real button for the keyboard. Cleanup
  still starts folded and keeps each chat's fold. Only the layout
  changed: nothing is answered, dismissed or retired.

- **Asks that no longer need you leave by themselves, and the most urgent
  come first.** The tray and Today's Your move kept cards that nothing was
  waiting on any more: a "Merge PR #112" decision whose pull request had
  merged on GitHub, a Review ask for a closed pull request, a "Ship or let
  go" warning for a sandbox boat had already deleted, an older ship ask
  raised again with a due time. Each time the tray or Today renders, and on
  every monitor sweep, Team now checks every waiting ask and adopted
  Harbormaster decision and retires it, with a plain reason on its card,
  when its pull request merged or was closed, its task shipped, was
  cancelled or was closed, its sandbox was deleted (Ship or let go), a
  newer ask about exactly the same work replaced it or was answered, or
  its grant expired. Pull requests are read through `gh` in one read-only
  query for up to 20, in the background, at most once every 2 minutes
  each; a lookup that fails keeps the card. One closed without merging is
  checked again, at most every 15 minutes for 30 days: reopened, its task
  comes back (a fresh Review ask or its Merge row), while the retired card
  stays retired. A newer ask replaces an older one only in the same chat,
  and only while it's open or answered: a ship ask raised again with a due
  time and answered there ("A newer ask about the same work was answered,
  so this one no longer needs you.") takes the older one with it, while
  one mid-confirm, or one that was itself retired or replaced, leaves it.
  A ready pull request task from before Team, with no ask, loses its Merge
  row the same way. Retiring fails closed: it never
  answers, approves, ships, merges or lets go of anything, uses or creates
  no grant, and a retired ask (the new `retired` state) can never be
  approved afterwards; an adopted decision is withdrawn with it,
  unanswered, and the task stays as it was. Today lists the last 7 days'
  retirements in a folded **Recently retired** group. Order, in the tray and
  in Your move: what's due, soonest first, with reviewed work ready to ship
  or merge; then decisions, by lead; then housekeeping (Ship or let go) in a
  folded **Cleanup** group. Anything waiting over 7 days with no due time
  goes to a folded **Older** group; a due one stays on top. The compact tray
  shows every due ask, never leaving one for Show all. A downgrade to 0.3.0
  can't read a retired ask: it's left out, with a note in Problems that an
  ask could not be shown.

- **A second repo the task didn't touch no longer stops a ship.** Ships
  refused when any checkout in the task's sandbox had a newer base than the
  review or the owner's OK saw, even a second repo the task never changed
  whose main moves daily through a release commit: "master moved since
  review" (auto-ship, an OK in the chief's chat), or "main moved past the
  approved commit" (a Team grant, the owner's OK in the task's chat). Each
  refusal cost a rebase and a new review. Now every one of those ships
  reads each checkout right before the push. A repo the task touched
  (commits on top of its base, or uncommitted or untracked files) still
  refuses when its base moved, and so does the task's own repo; a repo
  whose state the plugin can't read counts as touched. An untouched repo
  never pushes, wherever its base is (one that was already behind its
  base at review included): the ship step has no push for it, and checks
  right before the first push that it's still clean, at the approved
  commit and already on its base. The clean read catches the usual ways
  to hide an edit from git status (skip-worktree or assume-unchanged, the
  checkout's own exclude rules, a local filter driver, an untracked
  .gitignore beside tracked files); installed packages and caches
  (node_modules, a venv) don't count. No checkout's hooks run during the
  ship step. The ship's entry in Delivery says what moved (for a ship with
  the owner's OK, Your move's row and a Team ask's receipt too). Refusals
  name the repo and its branch: "acme/docs main moved since review t_…
  (reviewed on 1a2b3c4, now 5d6e7f8)". Known limits: a project can't mark
  a repo as a build input of another yet, so an untouched build input
  moving doesn't refuse (a follow-up); git status's own shortcut means a
  file edited and given back its old size and modification time reads as
  clean; and the OK in the chief's chat has no two-repo end-to-end test
  yet (it uses the same rule as auto-ship, which has).
- **Ship checks install dependencies first, so a stale snapshot can't
  fail them.** A sandbox started from a saved snapshot keeps the
  node_modules it was saved with. Once the lockfile gained a package,
  Harbormaster's own test and build failed there for a missing module, and
  the ship was refused (the base branch failed the same way). Now, before a
  repo's checks (package.json's or the project's own) and once its
  checkout is verified as the approved commit, the plugin runs the repo's
  frozen install: `pnpm install --frozen-lockfile`, `npm ci`, `yarn
  install --immutable` (Yarn 2+) or `--frozen-lockfile` (Yarn 1), or `bun
  install --frozen-lockfile`, from the lockfile it finds, at the version
  `packageManager` pins through corepack. By default (`always`) it runs
  before every check run, so stale node_modules can never get through,
  and a dependency added to package.json without updating the lockfile
  refuses the ship as out of date. `bb boat project set <id> --install
  frozen` opts into a faster mode with known limits: it installs only
  when a lockfile, package.json (any of them, the workspace members' and
  more, an ignored one too), package manager settings file, patch or file
  in `.yarn/`, node, the manager or its environment changed since the
  sandbox's last install that passed, something else installed into
  node_modules since, or that record or node_modules is missing (the
  record is kept in the sandbox user's state folder, never in the repo),
  and every time where it can't follow what the install reads (a link
  among those files, a dependency or workspace with a path, the repo's own
  install scripts, a pnpmfile or yarn plugins); it can't see what a
  dependency's own install script reads. `--install off` never installs;
  `bb boat project list` shows the setting. The ship's audit entry and the task's
  history say what ran or why it was skipped, the command and how long it
  took. An install that fails refuses the ship with its own reason ("Not
  shipped: dependency install failed (pnpm install --frozen-lockfile):
  lockfile is out of date with package.json."), never as a failing test,
  with tokens in its output hidden. One that changes a tracked file, or
  leaves a file git doesn't ignore, refuses too: the ship still pushes
  exactly the reviewed commit. The install has a 15-minute limit of its
  own, on top of the checks' limits.
- **A waiting request that started another way never starts a second
  task.** A request queued for usage still fired later, after the owner had
  OK'd starting it on the other agent and the lead dispatched it again:
  two tasks for one job. Now every start settles the waiting requests in
  its chat when it records its task. One it names (`replaces` on
  `boat_dispatch`, `--replaces` on `bb boat task start`), or one with the
  same title and brief for the same repository, base branch and parent, is
  marked started with the new task, and its card says "Started as t_… on
  Codex". One that only shares the title (or, for such a start, the brief)
  may be other work, so it isn't dropped on a guess: it waits on its card
  for the owner's **Same work, cancel** or **Different work, keep queued**.
  The queue's own start checks all this in the same step that records its
  task, and two starts of one request, or of two requests for the same
  work, make one task. A review or other start made outside the queue
  (`boat_review`, the overview's Review, an automatic review) does the
  same, and it starts nothing when its waiting equivalent started while it
  was getting ready. A start that names a request while its own request is
  already waiting replaces the named one.
- **An approval survives a follow-up that doesn't change the commits.** A
  follow-up turn used to reset an approving review as soon as it started,
  even when the agent only answered a question. Now the plugin compares the
  heads when the turn ends: in every repo the task touches, unchanged keeps
  the approval (auto-ship can still go ahead), and any new commit, amend or
  rebase, or heads it can't read, shows "Changed since the last review".
  While the turn runs, nothing ships on the approval, and a ship already on
  its way (in its checks or hold) stops if a turn starts before its push.
  A task chat's ship pushes only after a fresh reading that the chat is
  idle; one it can't read stops the ship and uses nothing.
  `boat_ship` still refuses a head that isn't the approved one.
- **A ship renews an expired sandbox GitHub login.** boat.dev puts a fresh
  login into a sandbox only at a start or resume, and `boat env upgrade`
  doesn't touch a sandbox already on the latest environment version ("0
  sandboxes upgraded"). Before a ship's checks, the plugin now stops and
  resumes the sandbox once to renew a login that ran out, then pushes
  exactly the approved head. When that isn't safe (other work in the
  sandbox, read fresh after the disk trim right before the stop, and a
  process reading that fails counts as busy; a task chat's machine, which
  bb stops with its own steps; or the resume could be a paid start) or
  doesn't help, the ship
  stops with the sandbox's id and the commands that fix it:
  `bb boat sandbox stop <id>`, then `bb boat sandbox wake <id>`. A
  checkout that finds the login expired names its sandbox and gives the
  same advice, and so does the setup checklist. Neither suggests
  `boat env upgrade` for it any more: that only moves sandboxes that are
  behind the environment's latest version.
- **Usage checks can use a recent cached reading.** When a refresh fails, Harbormaster uses a dated reading for at most 30 minutes and shows why and when it was read. Fresh checks are shared per account for three minutes, concurrent calls are combined, and rate-limited accounts back off for 5, 10, 20, then 30 minutes. Manual refresh uses the same budget. Real usage-limit refusals still block work. Flexible tasks prefer an agent with confirmed room; queued cards name unknown usage instead of waiting for the reset of an agent below the 95% handover cutoff.

- **Auto-ship decides checks per repo, so a repo without package.json no
  longer blocks a ship.** A task across two repos, one of them without a
  package.json (a Python or docs repo, say), was refused with "the
  approved commit has no package.json", so no task of such a project
  could ship automatically. Now each repo runs its own checks. It runs the
  project's checks for that repo if you set some. Otherwise it runs its
  package.json's scripts, as before (a package.json without a test script
  still stops the ship). A repo with neither runs no checks, and the ship's
  audit says "no checks defined for <repo>", but only when the base it
  lands on has no package.json either: a commit that deletes package.json
  stops the ship ("package.json removed; checks can't be skipped by
  deleting it"). Nothing ships on the review alone: a ship where no repo
  has checks to run is refused, and one check of the project's in any of
  its repos is enough. The plugin still verifies a repo with no checks
  before and after, exactly as any other: the approved commit, every
  file, nothing untracked. It decides "no package.json" only from the
  commit's and the base's trees, which it hashed itself.
- **A project's checks name the repo they run in.** `bb boat project set
  <id> --check unit="pnpm test:unit"` proposes a check for the project's
  first repo, never every repo. `--check lint@acme/api="make lint"` names
  another of its repos. The proposal shows each check's repo ("unit in
  acme/web: pnpm test:unit"), and its id covers them: the same commands
  in another repo are another proposal with another id, so "Approve
  checks c_…" approves exactly where each runs. Auto-ship and an OK in
  the chief's chat are bound to the repos too. Checks you approved before
  this run in every repo, as they did.
- **A test suite gets 50 minutes in a ship's checks.** Each check the
  plugin runs before a ship had 20 minutes, so a project whose test suite
  takes 35 had every ship refused with "test exited 124 (timed out)". Each
  check now has 50 minutes, and the whole run has 50 minutes per check and
  5 more (155 minutes for package.json's test, typecheck and build), so
  every check can use all of its time. A check past 50 minutes still stops
  with exit 124 and refuses the ship.
- **Shipping returns at once.** In a project that ships automatically (or
  with your OK in the chief's chat), the plugin's check run can take half
  an hour, and the orchestrator's `boat_ship` call ended first with no
  result; a ship on your OK in chat or a Team grant waited on its sandbox,
  its 30-second hold and the push the same way. Now `boat_ship`, `bb boat
  task ship` and the chief's ship on your words check the same OK and
  answer "Ship started" ("checks running (about N min)", or "a 30 s hold
  first so the owner can cancel it"); the checks, the hold and the push run
  in the background with every gate unchanged. The outcome comes to the
  task's orchestrator chat ("Shipped … to main (abc1234)", or why it
  didn't). Every ship that lands shows in Your move, one on your own OK (in
  chat, your tray or your Ship click) as "Shipped with your OK" with what
  landed and Undo; a ship that didn't land shows there with a notice,
  as an auto-ship failure does (not one you stopped with Pause). Pause,
  Cancel in the tray during a grant's hold, and closing or discarding the
  task still stop it before the push. A second ship of a task that's
  already shipping, from the chat, the CLI, the chief or your Ship click,
  answers "Already shipping, started <time>" instead of starting another
  run, even from a second copy of the plugin during a reload; a copy that
  loses a ship's record to another stops it before its push, with nothing
  pushed or spent. A ship a restart cut off is reported as "interrupted,
  ship again" once the plugin is back, before anything else ships that
  task.
- **Auto-ship works in repos whose `.gitattributes` convert files on
  checkout.** A file like `gradlew.bat` under `*.bat text eol=crlf` is
  written with CRLF, so its bytes never matched its blob, and every
  automatic ship of such a repo stopped with "a tracked file isn't the
  approved commit's". Now such a file counts as the commit's when it's
  exactly what git's own checkout writes for that blob under the commit's
  own `.gitattributes` and only its line endings differ, worked out in a
  scratch repo from blobs the plugin hashed itself, with no git config,
  attributes or filter of the checkout's or the sandbox's. Any other
  difference still stops the ship: an edit, LFS, a filter in the sandbox's
  git config, a conversion the commit doesn't ask for (`core.autocrlf`, the
  checkout's `.git/info/attributes`), or one that can change what the code
  means (`working-tree-encoding`, `ident`).
- **A check run counts only if it ends on its own.** The run must end with
  its marker and exit 0, so lines a check's process writes into the run's
  output before killing it no longer pass a ship.
- **A project's own checks, proposed by anyone, applied only by your
  words.** When package.json's scripts aren't a project's real gates (a
  full build that can't run in a sandbox, tests that need other tooling), a
  project can have checks of its own: ships the plugin checks itself then
  run exactly those, in order, with bash in the approved checkout, after
  the same checks of the checkout as before and with the same limits (50
  minutes each; the run has 50 minutes per check and 5 more). Projects
  without them are unchanged. Anyone proposes them, an agent included:
  `bb boat project set <id> --check unit="pnpm test:unit" --check
  lint="pnpm lint"` (`--check none`: back to package.json's;
  `--withdraw-checks` withdraws one). A proposal gets an id from its
  commands (`c_3f9a2b`) and waits, with that id and its exact commands, in
  Your move and the tray of the chief's chat (to read), a message there and
  a notice on your devices. Nothing changes until you tell the chief
  "Approve checks c_3f9a2b", from your phone too; "Approve checks for
  <project>" doesn't, and a changed proposal has another id. There's no tap
  for it: bb can't tell its app from a client using its CLI. `bb boat
  project list` shows the checks in effect. Auto-ship covers exactly the
  checks it was turned on with (a change turns it off and tells you, and
  words written before it don't turn it on), and every change, a removal
  included, sends "Checks changed for <project>" with the commands.
- **An OK in the chief's chat to ship a task is bound to its checks.** It
  carries a hash of the checks the ship runs (every project's on that base,
  as they were when you wrote), and the plugin compares it after every step
  it waits on, the check run included, and last right before the push, in
  the step that uses your OK. A change of the checks in between refuses the
  ship and spends nothing; before, a change during the run still used it.
- **No import sets a project's checks.** A backup lists them, but an
  import, from bb's CLI or the settings page (which any bb client can
  call), keeps the project's own and says "Checks not restored"; propose
  them again and approve them.
- **Manage tasks from this chat** replaces Coordinate from this chat. The
  strip under the composer ("Coordinate their work from here?") is gone: a
  chat that started two or more tasks now ends its task strip with **Manage
  these tasks from this chat…**, and the ⋯ menu has **Manage tasks from this
  chat…** and **Stop managing tasks…**. The dialog says in plain words what
  changes. Team's chats (every member's home chat, project leads' included,
  now or before, and the chats assignments run in) never get it, and the
  plugin refuses to make one an orchestrator from anywhere, the command line
  included, with the reason. A project lead's chat is the one exception to
  the refusal, so Team can adopt the lead again when it manages tasks again.
- **Team: a calm, unambiguous Waiting on you tray.** In the chief's chat
  the tray now starts folded to one line, "3 things could use you · Nora
  recommends: Ship to Web app main" (two at most when the recommendation
  is long, ending in an ellipsis, with the whole line as its tooltip), and
  remembers per chat whether you opened it. Open, it shows at most three cards, then "Show all · N more".
  Its dot is grey, and turns amber only when something is overdue.
  - **Buttons say what happens, in full.** A label is never cut: a long
    one wraps to a second line, on a phone too, and nothing adds "…" any
    more ("Ship…" looked cut off). One rule does this for every button that
    answers an ask or a decision, wherever it shows: the tray, a chat's
    strip, Today, an ask's own page and its confirmation, the board's
    detail, and Harbormaster's decision cards in the chat, on the overview,
    the homepage and Today. No button grows past its container. A ship ask's button says where the
    work lands, "Ship to Web app main", written by Harbormaster from the
    task, not the agent; open ship asks raised before this are relabelled
    once. A pull request's reads "Merge PR #126 into main". The confirm
    button never says "Apply this action": an older ask shows the
    option you chose, and an adopted decision "Send “Ship it” to Web app
    lead". Your move's decision options show whole too. Long labels are
    kept whole end to end, a long project or release branch included: a
    label past what 0.3.0 reads (100 characters, 120 for a confirm) keeps
    its whole text beside a shortened copy that only a downgraded install
    shows, and a Harbormaster decision's long option reaches its lead whole.
  - **One recommended action per card.** The recommended option is the
    primary button, with "Recommended: … because …" on the card.
    `team_create_ask` now requires exactly one recommended option and a
    reason (`recommendedBecause`), and its text asks for labels that say
    their outcome. For an older ask with none, the chief can record one
    with the new `team_recommend` ("Recommended by Nora: …"). An adopted
    Harbormaster decision takes the orchestrator's own recommendation and
    reason. A pull request's Review ask recommends the merge only while its
    independent review approved the head the pull request has now; it
    follows the review each time Team syncs, so a later approval adds the
    recommendation and new commits or a newer verdict take it away. A ship
    ask whose task ran a turn after it was raised shows no recommendation.
  - **Harbormaster fixes it instead of handing you homework.** When a
    ship confirm can't read the task's commits because its sandbox is
    stopped, it resumes the sandbox and reads again. Only if that fails
    does it say so, plainly ("Couldn't wake the sandbox of … to read its
    commits. Try again in a few minutes."), with one Try again button.
    Tasks sharing a sandbox share only its wake: each confirm reads and
    shows its own task's commits.
  - **Finished work leaves.** An ask whose work is already done no longer
    shows in the tray, a chat's strip or Your move, and the Nora tile stops
    counting it. That's read from the task itself, also for tasks from
    before Team was on: closed, its pull request merged, or shipped since
    its last turn or since the ask.
  - On a phone, tray buttons are at least 36 px tall, and three open
    cards scroll inside the tray so the composer stays on screen.
- **Ships work again on connections that drop silent requests at 60 s.**
  Every ship failed with "the checks couldn't run in the sandbox (could not
  reach the Boat API … peer closed connection without sending TLS
  close_notify)": each sandbox command was one silent request to boat.dev
  (`boat exec --timeout <=600`), and some paths, such as a VPN on the bb
  machine, drop those at exactly 60 s. Every sandbox command now streams:
  boat's own `--timeout` is above 600 (the caller's time limit plus a
  minute, at least 601 s), the mode where boat streams the output. If the
  stream drops anyway, the plugin
  reattaches (`boat exec --attach <pid>`) instead of failing, and boat's
  offsets make sure each byte of output counts once. Only the command's exit
  code decides, read from boat's exit event (in this mode the CLI itself
  exits 0): a dropped connection never reads as a failed check. Output
  that can't be accounted for is an error, never a result. The plugin
  enforces each command's time limit itself and stops the command
  (`boat exec --kill <pid>`) when the limit passes or the caller gives up;
  boat's own limit, a minute later, stops it if bb isn't there to.
  The checks for an automatic ship get their whole limit (boat stopped
  them at 10 before). stdout and stderr keep their first 8 MiB each. The
  check run's script is unchanged. The manual disk trim that Needs you
  shows for a sandbox too large for its size now uses
  `boat exec <id> --timeout 900`, so it streams too.
- **Team: the open-assignment limit counts only real Team work.** Harbormaster
  tasks shown on the board no longer fill the chief's 16 slots, so a busy day
  of cloud tasks can't stop the chief from assigning work. Notifications never
  count and are never refused. When the limit is reached, the refusal says
  what holds it: how many are queued, running, waiting and so on, and the
  oldest three by title. A task's board entry now belongs to the member whose
  chat runs it (a project lead's tasks are the lead's, not the chief's), and a
  task whose commits shipped after its last turn shows as done, so Ship clears
  it from the board. The task and its sandbox stay as they are; a new turn
  opens it again.
- **Approve anything by talking to the chief.** With Team on, your own
  message in the chief's home chat now approves work, for any project, as
  your words in a lead's chat or a tap in the tray do: "Ship t_ab12cd34",
  "Ship everything that's reviewed" (or "… in <project>"), "Approve k_…",
  "Turn on auto-ship for all projects". The chief passes them
  to the new `team_owner_approve`, and the plugin checks them itself: a turn
  you started, typed in bb's app, its web app or on your phone (never a
  relay, another chat, an agent, a tool result, a message any plugin sent,
  Harbormaster's own notices included, or a send through bb's CLI or SDK:
  bb's record of which plugin sent a message decides), in the chief's current home
  chat, your latest message there, written after the work last changed, and
  the whole message one command naming what it approves (a task or ask by
  its id, a project, or "all ready"; "Ship it" names nothing there, and a
  quotation such as "the designer said ship it" never counts). The plugin then keeps
  a consent record with your message's id and text, and acts: each ship goes
  out only at the head an independent review approved before you wrote,
  after the checks the plugin runs there, pinned to that commit (a pull
  request merges at its reviewed head once GitHub's checks pass), and
  "everything that's reviewed" covers only work that was ready with an
  approving review at its current head when you wrote, in its project's own
  repos. A message added to the chief's turn since (a steer) voids it. A
  notice that reaches the chief's chat while it works on your words waits
  for its turn to end and changes nothing; a message of yours does. The chief tells you what shipped and what
  didn't, item by item; Your move shows each ship as "Shipped with your OK"
  with **Undo**, the lead's chat is told, and your devices get a notice. A
  lead's `boat_ship` accepts the same record while it still matches the
  work, and a lead's ship ask for work you already approved there comes back
  answered with no tap; a relayed "the owner approved" stays data. An ask
  that spends money, messages people, uploads personal data, deletes or
  gives full access on your Mac counts only when you say so ("Approve the
  spend k_…"). Throwing work away is never approved there: you do it in
  the task's lead chat or with Close on the overview. Each message of
  yours approves each item once, so a held send you Cancel needs new
  words. An approval not used yet lasts until your next message in the
  chief's chat, whatever it says (a pasted notice or quote too, and even
  while Team is off), and 2 hours at most: bb's record of who sent a
  message decides, never its text. Turning Team
  off, pausing a lead or the chief, archiving a member (a lead's chat
  turned off as an orchestrator included), moving the chief's home or
  restarting the plugin ends every unused approval for good, even for a
  ship whose checks are already running; turning Team on or resuming
  revives none, and only new words approve again. Every approval written from your
  words, and the push or merge itself, goes through one final check run
  with nothing in between: an edit to your message, a move of the chief's
  home chat or a pause while the plugin works stops it. Auto-ship turned on from the
  chief's chat keeps its 30-second hold, notice, Cancel and Undo, covers the
  projects as they were when you wrote, and each message counts once per
  project (docs/team/SPEC.md §5.13, SECURITY.md).

- **Team: Your move is one place for everything waiting on you.** Today's Your
  move now lists, besides every open Team ask, Harbormaster's open decisions
  no ask adopted (with an adopted decision's concise title), work ready to
  ship or merge from every project's overview, tasks that need you or
  stopped on an expired sign-in (or "Needs access" when a repository refused
  it), and missing sign-ins from setup, checked again when Today opens. Each
  shows once (an adopted decision is its ask), grouped by
  lead with the chief first and newest first, with one-line titles, the asker,
  the project and the age. Ship and Merge open the same confirmation in the
  task's chat as the overview's buttons; a decision's own options answer it
  with one tap, queued with Undo like on the overview, with the result in a
  short toast (one answer per decision is ever delivered, whichever surface
  taps first; a tray answer that lost the race shows no receipt, a delivery
  stuck for 30 s lets go, and a decision withdrawn meanwhile says so); asks
  keep their confirm step, the
  shared merge confirmation, held-send Cancel, receipts and Undo, and an ask
  just answered keeps its place for its receipt. Open goes to the sign-in
  page or the chat. The Nora tile and the nav badge count the same rows, from
  one reading that's reused until something changes.
  Buttons never cover a row's title: rows lay out by the Your move column's
  own width, so one or two buttons sit beside the title only where it keeps
  room (from 520 px), more go under the text, and long options wrap or end in
  an ellipsis. Phone widths get 44 px buttons and long titles end in an
  ellipsis, and all five Team tabs fit on a 360 px phone.
- Add Ask Nora on the Team page and as a rebindable Mod+Shift+J command:
  a focused quick ask, waiting asks in urgency order, and keyboard dismissal
  with focus restored. Messages go to the chief's current home chat. The
  light-theme entry button uses the handoff's accessible border contrast.

- Say which usage window ran out, and when it resets, in handover and limit
  notices: the task history entry, the `[boat]` notice and the `agents_at_limit`
  error (also the relay's lines and the new-task and follow-up notes). For
  example "Codex reached its 5-hour limit (resets 18:40 UTC); continued on
  Claude. Its weekly limit isn't affected, so new tasks can still use Codex
  after the reset." When the provider doesn't name the window, they say
  "window unknown" instead of implying the agent is out. The advice to send new
  dispatches to the other agent now appears only when the weekly limit is the
  one that ran out, and for Claude it first suggests switching to another
  Claude account before using Codex. The window comes from the provider's own
  window labels and error text; it is read from an answer only when the turn's
  whole answer is a harness limit notice. The weekly pace advice also keeps
  Claude first. A harness notice such as "You've hit your session limit" or
  "5-hour limit reached" as a turn's whole answer now triggers the handover
  too. An answer counts as a limit notice only when all of it is one (with an
  optional reset time), so an ordinary answer that mentions a limit, such as
  "Added a 'Usage limit reached' banner", no longer hands the task over and
  drops the answer.

- Restore typecheck compatibility with plugin SDK 0.6.205 while retaining
  support for 0.6.104, 0.6.132 and 0.6.157. Keep context card headings and
  dispatch wait timing compatible with older bb releases, preserve the
  keeper's complete thread listing, and narrow the shared thread-role hook
  input to the IDs it uses. The minimum SDK and plugin versions are unchanged.
- Team held sends have a real Cancel throughout the 30-second hold. Cancelling
  restores the unanswered ask without pausing the member or opening a problem.
  The sent receipt stays for 10 seconds while other asks remain interactive.
  Cancel remains reachable when three earlier-due asks fill the tray, and
  cancellation preserves the original answer and provenance in the ledger.

- Team Merge actions now open Harbormaster's existing merge confirmation in
  the task chat. Team shows the approval and verified outcome as a receipt;
  PR checks and commit details stay in the shared confirmation. Cancelled,
  changed or unverified requests cannot claim a completed merge.
- Merge confirmations only deduplicate for the same Team ask and revision.
  An incompatible request invalidates the pending confirmation and requires
  a fresh one, including when Team is enabled after a native request.
- Team keeps the last observed needs-you count owner when reading bb's thread
  list preference or plugin list fails. A transient error no longer brings
  back the native nav badge beside Workbench's tile, which counted every ask
  twice. Only a cold start with no successful read keeps the native count.
- Harbormaster decisions adopted into Team get a concise, complete title
  instead of the question cut at 80 characters mid-word: the decision's
  short label, a short form such as "Ship or let go: <task>" for the
  stale-sandbox question, the question itself or its first sentence. The
  full question and context line are stored as the ask's context, bounded at
  word boundaries to the limits 0.3.0 reads, and the native decision is never
  changed; its answer goes back to the lead quoting its own question. The
  meta line is the decision's context line, its task or the
  sandbox deadline, never "Continuing the project work". Asks adopted
  earlier are rewritten once while still open; their options, answers and
  grants are unchanged, and a tap on the old wording is refused as stale.
  A first sentence never ends at an abbreviation such as "e.g.", "i.e." or
  "vs.", or before a lowercase word, so a title can't look cut. A long
  one-sentence question with no short label reads "Decide: <task>" when its
  task is known, cut between words, before the generic "Answer this project
  question".
- Tray titles stay on one 13/18 line and end in a CSS ellipsis, with the due
  part always visible; the meta line is one 12/16 line. The full wording of an
  adopted decision (its question and context line) is the row's tooltip and
  accessible label on the tray, Today and the strip, and the tooltip on a
  held-send line and in Ask Nora's waiting list, whose search finds either
  wording.
- Every Team asker wears their own face (HANDOFF §5): the chief Nora's,
  specialists their designed face or member avatar, and project leads the
  graphite lead box with their project's glyph instead of a "P". A renamed
  lead keeps its glyph through its project; leads of projects without a
  designed glyph get the box with the sidebar's folder glyph. The Web app and
  Docs boxes now use their idle art rather than the 55 % "quiet" dim. Only an
  asker Team doesn't know gets a neutral disc, never Nora's face. Ask Nora's
  composer always shows Nora, also before Team has a chief record.
- The tray's Fold/Unfold, Show all, Next line and row buttons show a focus
  ring only for keyboard focus (`:focus-visible`, as in the task panel and
  Ship form), so a mouse click no longer leaves a square outline. Fold's ring
  is rounded, and full-width rows draw theirs inside the tray. A held send's
  Cancel keeps its own link-coloured ring.
- **One tray tap instead of a pasted approval.** With Team on, a project
  lead's `boat_ship` (and `bb boat task ship`) also accepts a scoped Approve
  ask you confirmed in the tray: action class `ship`, the task id as target,
  that lead as member, unexpired, with uses left and not on hold. Shipping
  spends one use right before the push and records what shipped on the ask.
  An ask for one task and one use covers the commits the plugin read when
  you confirmed, and only if it was raised after the task's latest turn: a
  newer turn (a conflict's rebase too, even one that only touched
  CHANGELOG.md) needs a new ask, as the chat check needs a new OK. An ask
  for several tasks or uses is a standing grant: each use ships only the
  head the task's latest approving review recorded, so new commits need a
  new review first. Right before the push the plugin reads the sandbox's
  head; if it isn't the approved one, the ship is refused and spends
  nothing.
  A refused `boat_ship` now tells the lead to raise that ask instead of
  asking you to type a line. Pull request merges keep their Review ask.
- **A relayed approval never counts.** The "you wrote in this chat" check
  behind `boat_ship` and discarding work counted Team relays from the chief
  as your words, so a relayed "the owner said ship it" could ship. It now
  skips Team relays and messages another chat sent (bb marks those
  "[bb message …]"), like other plugin messages.
- **The chief can ask for a lead.** When you approve in the chief's chat,
  the chief raises the ask for the lead: it shows in the lead's chat and
  only the lead's guard can use it. After you confirm a scoped ask with no
  assignment, its member gets a labelled answer relay so it can carry on.
- **Every ask is attached to a chat.** An ask without a chat now goes to its
  member's home chat, so it shows in that chat's strip on the phone too; an
  ask with no chat at all is refused. Open asks saved without a chat move
  to their member's home once, the first time Team prepares after updating.
- **Your tap counts like the overview's Ship.** A tap in the tray or strip,
  on the desktop or the phone, now records your consent the same way the
  overview's Ship and Merge buttons do: through the plugin's UI handlers,
  as one consent record bound to the ask's revision and the option you
  chose, used once. A replayed or stale tap is refused. The ship guard,
  `team_grant_use` and the Merge confirmation all read that record. Agent
  tools can't make one, and an agent's typed reply never makes a grant
  without your confirm in bb. Confirm, held sends and Undo are unchanged.
  bb still can't tell its app from a `bb` CLI client, so an agent with CLI
  access reaches these handlers as the app does, as it always could for the
  overview's Ship (docs/team/SPEC.md §5.11).
- **A decision answer is your tap too.** Answering a Harbormaster decision on
  the overview, in the chat tray or in Today's Your move now records your
  consent like the overview's Ship, and another plugin can't answer for you.
  With Team on, the orchestrator gets it as a labelled answer: it answers
  the question but is never the OK to ship or discard, which go through
  your Ship or a Team approval.
- **No more "unverified tap".** Receipts say where an answer came from in
  plain words: Tapped in bb, Confirmed in bb or Typed reply. Older taps
  from the app are relabelled once; an older grant without a consent record
  shows one button, **Confirm again in bb**, which opens the usual confirm.
- **Fixes to the ship grant.** It counts the work from when the latest turn
  was reported, not from when the poll saw the turn end, so an ask raised
  while the turn was still committing doesn't cover it. A scope still
  waiting for you moves with its ask when a project gets a new lead chat.
  The one-time ask backfill leaves a confirm you have open alone. An older
  held send without a consent record shows **Confirm again in bb**, never
  "Sending in N s". The chat check no longer looks for a sender on chat
  messages, which bb's chat outline never carries; relays are still skipped
  by their label.
- **The ship confirm shows Harbormaster's facts.** It lists each task's
  title, base, commit count and head as the plugin read them, never the
  agent's words, and Confirm waits until they're read. A ship ask may only
  name tasks its lead runs from its home chat. The Merge confirmation, which
  already showed GitHub's facts, now accepts only the consent for its own
  request id.
- **30 seconds to change your mind.** A ship under a Team grant and a merge
  approved with a Team ask's own Merge… now wait 30 seconds before they run: the tray
  and the chat's strip show "Shipping in N s" or "Merging in N s" with
  Cancel, and your devices get a push notice, even with Notify my devices
  off. Cancel reopens the ask and nothing runs. SECURITY.md says why: bb's
  CLI reaches the same handlers as its app. Your own Ship and Merge (the
  overview's, Today's Ship and merge rows, the task card's) don't wait.
- **A failed ship says why.** A push that fails after using the approval
  still spends the use, and the receipt now says it failed and why; Today
  lists it under Problems.
- **Asks only in chats their member owns work in.** `team_create_ask`
  refuses a `threadId` that isn't the asker's home or a chat it owns work in
  (for the chief asking for a lead, that lead's), so an agent can't put an
  ask in another project's chat.
- **Ships automatically after independent review.** A project's Delivery
  (Settings → Plugins → Harbormaster → Projects → <project> → Delivery) has
  a third choice: approve once and its work ships, or its pull requests
  merge, without an OK per item. Only you turn it on, by saying so in your
  own message in the project's orchestrator chat ("Turn on auto-ship"); the
  orchestrator passes it to the new `boat_delivery_policy`. There's no
  settings switch for it, because bb can't tell a tap in its app from an
  agent using its CLI; Delivery explains how and links to the chat. The
  plugin reads the message itself: a turn you started, in bb's app, its web
  app or on your phone (a message any plugin sent, or one bb says came
  through its CLI or its SDK, never counts), your latest
  message, used once and written after the last Pause (a message queued
  before a Pause counts from when you wrote it, not when it was sent, and
  a Pause on a paused project still counts), and
  the whole message is the command, like "Turn on auto-ship" or "Resume
  auto-ship for this project". A command inside a longer message never
  counts: "Explain how to turn on auto-ship", "Don't turn on auto-ship"
  (with any apostrophe), a question, a condition, a quotation, "the
  reviewer said" or a relay. It starts after 30 seconds with Cancel and a
  push notice, and covers the project's repos and base branches at that
  moment: changing them turns it off and tells you. Then `boat_ship` ships
  only when a separate review task approved the exact head and the base
  hasn't moved, and the checks passed on that head: GitHub's for pull
  requests; otherwise the plugin runs `npm test` (and `typecheck` and
  `build` when the approved commit's package.json has them) itself in the
  sandbox at that commit, checking before each one that the checkout is
  still exactly that commit, whatever the checkout's git config or index
  says (against a fresh index built from that commit, never the
  checkout's own: every file of the commit compared byte for byte and by
  its exec bit in the checkout the checks run in, so an edit hidden from
  git status counts, and nothing that isn't in the commit, so an untracked
  `makefile` or `.npmrc` hidden with `git add -N` and an index flag
  counts too); a test
  that edits package.json to skip the others fails the ship, and a
  review's own report of its checks never counts. After a 30-second
  hold it pushes exactly that commit, never a rebased one; after a rebase,
  a new approving review is enough. It never goes past branch rules or
  required reviews, never forces or deletes, and stays on the project's
  base branch and repos; discards, paid starts, Frontier at max and XLarge
  sandboxes still ask you. **Pause**, **Turn off** and **Pause all
  auto-ships** stop it at once, even while its checks run or right before
  the push; resuming takes your new words in the chat. Every automatic
  ship is logged and shows in Your move as "Shipped automatically" with
  **Undo** (a revert commit or revert pull request) and a link to the
  settings (a ship that lands in one repo and fails in the next shows the
  landed one too); failures show as "Auto-ship failed" and reach your
  devices. In
  those projects Your move asks nothing else about shipping, a ship by hand
  needs your own message to be the command to ship it ("Ship it", or
  "Ship <task id>" once other work was reported since; "Explain how the
  ship button works" doesn't count, a task's title is never read as its
  name, and a branch you name must be the task's own, spelled exactly), and `boat_protocol`
  tells the orchestrator to ship after an approving review. The project
  editor's "How work lands" is now "Delivery".
- **Stale approvals leave the tray.** An approval that no answer could make
  usable no longer waits on you: an older repo-wide ship ask (a
  `repo:branch` target from before ship asks named tasks), one whose time
  ran out, or one whose lead was replaced or whose member is paused. Team
  closes it with a plain reason on its card ("This older repo-wide
  permission no longer applies. Reviewed work now ships per task, or
  automatically once you turn on auto-ship in the project's orchestrator
  chat."), it drops out of Your move and the tray, and its confirm never
  opens, so tapping it no longer fails with "Harbormaster has no task …"
  and comes back unanswered. Nothing is widened: a repo-wide target is
  never mapped onto tasks, a grant still left on such an ask is revoked,
  and per-task and standing ship grants work as before.
- **An approval for work that already shipped is closed, with its reason.**
  Besides leaving the tray and Your move (Finished work leaves, above), a
  ship ask whose tasks all have their work on the base branch already
  (shipped another way since their last turn, such as from the overview,
  auto-ship or the chief's chat, or with nothing left off the base) closes
  with "This work already shipped: its commits are on the base branch, so
  this permission no longer applies. New work gets a new ask." One whose
  tasks were closed unshipped says "This task was closed", and a pull
  request's Review ask whose task merged says "This pull request already
  merged". A task with a turn running is never judged (its ask stays,
  hidden while what it asked about has shipped), and an ask that still has
  a task to ship stays.
- **A ship confirm that can't read the commits says so and stays open.**
  When the plugin can't read the task's commits (a stopped sandbox), the
  confirm shows why in place of "Reading the task's commits…", once, with
  **Try again** and **Cancel**, instead of looking unanswered again.
- **A ship ask that names its task ships again.** When a lead's ship ask also
  named its task, the tray, the strip, Your move and the ask's page opened
  the Merge confirmation instead. For a task with no pull request, the
  button greyed out, the card said "This task has no pull request to merge.",
  and nothing shipped. Every surface and the server now go by what kind of
  ask it is. A ship ask opens the ship confirm, with the commits
  Harbormaster read and the 30-second hold, then ships and records the
  ship. Only a pull request's Review ask opens Merge. `team_create_ask`
  refuses any other ask that names a task with no pull request. A ship ask
  over several tasks now always goes by all of them. It stays in the tray
  until every one has shipped, and it stays open when the one task it names
  is done. Your move shows it in place of each task's own Ship row.
- **Approved ships push the approved commit.** A ship under your explicit
  OK in an auto project, or under a Team grant, pushes exactly the head it
  was approved at, without rebasing it; if the base moved past it, nothing
  is pushed and the task rebases for a new approval.
- **Auto-ship's own check run trusts no unverified git object.** Which
  checks an approved commit requires now comes from the package.json bytes
  the plugin hashed against the commit's tree, hashed again with `git
  hash-object` against the tree's entry and read only once the checkout is
  confirmed to be that commit, never from a blob in the sandbox's object
  store, so a forged loose package.json blob can't drop `typecheck` and
  `build`. The commit and every tree under it are hashed against their IDs
  too, so a forged subtree can't make an edited file look like the
  commit's. A manifest or object that doesn't verify refuses the ship
  ("Auto-ship failed").

## 0.3.0 (release candidate, not tagged)

`main` at `1c1dc88` plus the reviewed Sandboxes branch (#45) and Team phase 1a
with its spec branch (#47). It hasn't been tagged or published. Sources,
checks, install, rollback and what is still pending are in
[docs/release-0.3.0.md](docs/release-0.3.0.md).

**Upgrade notes**

- Update both plugins together: `boat` and the optional `harbor` companion
  share the version. A Git tag doesn't update a local path install; rebuild
  and reinstall the path (see the release notes).
- Team is off by default. Nothing changes until you turn on **Enable Team**.
- The database only gains tables and columns (Mac leases, start queue, Team).
  Never delete the plugin database to roll back; an older version ignores the
  new tables.

### New in this candidate

- **Team (off by default).** A chief of staff (Nora) in a pinned home chat in
  Personal, with each Harbormaster project's current orchestrator as its lead.
  The chief assigns work with a checkable "done when", consults and notifies
  leads, and asks you through one ledger of asks with a Confirm step for risky
  actions, receipts and "Wasn't me? Pause and revoke". Today and Board replace
  the Cloud agents overview while Team is on; Sandboxes, Usage and Projects
  stay. Harbormaster decisions and finished pull requests become asks. Turning
  Team off keeps its records and the chief's chat. See
  [docs/team/INSTALL.md](docs/team/INSTALL.md).
- **One ask tray, above the chief's composer only.** The tray follows the
  design handoff: "Waiting on you", most urgent first, the first three asks and
  Show all for Today, Fold, the asker's own face, full titles and what an
  answer unblocks. A chat that an ask blocks gets a one-line strip above its
  composer instead. Nothing Team shows in the thread context card, so the list
  is never mounted twice.
- **One needs-you count.** With Workbench drawing the thread list, chosen
  explicitly or by bb's automatic default, the count is on the chief's tile
  only and the Harbormaster nav entry shows none.
- **Sandboxes: machine states and account usage.** Current machines, account
  usage for the billing period and saved snapshots are separate. Guest power
  shows as on, off or unknown with its failure reason beside it; a held lease
  never counts as a running guest. Instabox usage is the account total;
  the Mac breakdown is a local estimate and marked so.
- `sidebarState` gains an optional, versioned `team` block for Workbench
  ([docs/team/SIDEBAR-DTO.md](docs/team/SIDEBAR-DTO.md)). Without Team it is
  unchanged.
- Builds and typechecks with Plugin SDK 0.6.157 (bundled by bb 0.50.1) as
  well as 0.6.104 and 0.6.132.

### Already on main since 0.2.8

- Run Mac tasks on Instabox and Scaleway Macs, with a lease ledger that
  reuses held Macs, records fixed minimums and hands idle Macs back.
- **Your Mac:** run Mac tasks on your own Mac over SSH, in an isolated VM or
  account, for $0 rent.
- Choose a rented Mac per task from live provider offers, approve the exact
  provider, model and price, and recover an already allocated Mac without
  renting another one.
- Suggest a monthly Mac when real lease costs justify it; it never rents one.
- Provision GitHub and agent access for SSH-reachable task machines, and select
  Instabox proxy Secrets and check GitHub before renting.
- Repair a broken Codex install before a task chat opens.
- Rename the visible plugin to Harbormaster; `bb boat` keeps working.
- Scope automatic paid Claude continuation to one approved task, and keep
  confirmed queued starts reliable across monitor changes.
- Show which agent can run now, and why, in Usage limits; show Claude extra
  usage as the Account Pooler last saw it.
- Keep goals and existing workspaces across provider handovers.
- Open a queued start's card from its row and name the reset day.
- Use `bb harbor` in the companion's help and usage errors, keep JSON and command data unchanged, and report cancellation as `cancelled`. Document the explicit `bb plugin run harbor` fallback when another plugin owns the short name.
- Add the optional Harbormaster CLI companion (`harbor/`) for `bb harbor`. It forwards to the existing `bb boat` handler, preserving commands, settings, context, errors and safety checks. `bb boat` continues to work with the main plugin alone; `bb harbormaster` still needs native alias support in bb.
- Settings has a Sandbox providers section (boat.dev, Instabox, your Mac, a monthly Mac, each with its status) and a Runs on section with one dropdown per project. boat.dev and, once turned on with its key stored, Instabox (Linux) can take work; the Mac rows are greyed out.
- Show where each task runs: a second line under each task in the tasks-started card ("boat.dev · Default"), the provider on a task chip when it isn't boat.dev (with the details on hover), and a Runs on column in Cloud agents › Sandboxes instead of Size.
- Run projects on Instabox Linux machines as a second sandbox provider, next to boat.dev (still the default). Turn it on with `bb boat config set instaboxEnabled true`, store your Instabox API key in bb's settings for the plugin (a secret setting), and pick where a project runs in Settings › Runs on, with `bb boat config runs-on <project> instabox` or with `bb boat project set <project> --runs-on instabox`. Headless tasks use Instabox's own agent runner; task chats install bb over Instabox's exec API, kept out of the machine's exec history, and an activity lease keeps the machine awake while a chat works. `bb boat doctor` checks Instabox when it's on, and `bb boat providers` shows each provider's state. With Instabox off or no key, its projects' new tasks refuse with what to do.
- List sandboxes, previews, snapshots and usage across every enabled provider. One that can't be reached is named, and its sandboxes count as unknown, never gone.
- Check out repos, check the GitHub login and ship over any provider's exec, and run boat.dev's login-script and disk-trim steps only on boat.dev.
- Wake Boat sandboxes gently: at most 2 a minute account-wide, with a doubling pause after a failed wake, on every path that resumes one.
- Turn off Ubuntu's login message scripts over boat's exec API before bb's SSH setup; one could hang on a file not restored yet, so SSH sessions never started.
- Tell why a sandbox didn't wake (boat.dev still restoring its disk, a refused restore, a stuck SSH session, SSH unreachable) on bb's machine card and the sandbox's tasks. Retry later by itself (2 to 16 minutes), and after 5 failures put it under Needs you.
- Back off stopping and deleting a sandbox after boat.dev fails one.
- Move a sandbox off a boat.dev node that keeps failing its disk, once the plugin itself has seen the same failure for over 15 minutes. It checks first with a test fork, then makes a plain stop, and forces it only if boat refuses it. All this happens on its own only when no chat or task there is busy and no git checkout has unpushed, uncommitted or stashed work. Otherwise it goes under Needs you, with the commands and the last snapshot's time.
- Recognise bb's daemon broken by an auto-update (an npm zombie, its unit stuck stopping, a module it can't load) and put the repair by hand under Needs you.
- Trim the disk blocks deleted files freed (`sudo -n fstrim -av` over boat's exec API) before every stop the plugin makes on purpose, so boat's snapshot doesn't outgrow the sandbox's size. Only while the sandbox runs, at most a minute, and it never fails the stop.
- When boat refuses to start a sandbox whose data doesn't fit its size, say so in plain words and put the way back by hand under Needs you: one start on Large, a trim and a cleanup of dangling Docker images, a stop, and a start on its own size. The plugin never starts it on a larger size itself. A move to a smaller size that boat refuses this way goes back to the old size, without a Needs you item.
- With automatic paid Claude fallback on, continue Claude chats that stopped at a usage limit once paid Claude is available: a pending provider retry is sent now, a skipped one is retried. Any Claude Code chat on this bb; headless tasks only with the headless opt-in.
- One automatic resume per stopped turn, at most ten per pass and three seconds apart. Nothing is continued on a stale, rejected or held reading, or after an auth, credit or spend-limit failure.
- New setting, Resume chats stopped at a limit when paid Claude is available (on by default, only with the fallback on), and a per-project Never continue on paid Claude (`bb boat project set <id> --paid-claude never`).
- Tasks record the resume, orchestrators hear once per pass which workers continued, and the usage view counts the chats resumed in the last day.
- Pace resumes so they can't become a burst of wakes: failed attempts count toward the ten per check and wait their turn, a failure ends the check and backs off (5 minutes, doubling to an hour), machines that are starting, stopping or failed are left alone, and waking one takes one of two wakes a minute, shared with the watchdog.
- Leave a chat alone when provider-retry or bb's queue answers in a shape this version doesn't know, instead of retrying on a guess.
- The paid resume's and the watchdog's wakes take their slot from the same wake pacer as every other wake, kept for that machine so its resume doesn't take a second one: all wakes together stay at 2 a minute. The pace, the pause after a failed wake and the 15-minute hold are saved together.
- The watchdog tries a machine whose resume keeps failing again 3, 6, 12 … minutes later, at most an hour apart, and from the start once the machine is back, instead of every 3 minutes. Its notice counts from that, or from the shared pause after a failed wake, whichever ends later.
- A machine that failed to start long ago is skipped on its own instead of holding every wake; only a failure of a wake the plugin made holds them, found by looking again at each machine it woke in the last 15 minutes, on every check. The watchdog's resumes share the wakes and wait out the hold, but a machine whose watchdog resume keeps failing never holds the others; its notice says when it's tried again. A chat's try cut off by a restart may go again after ten minutes, only while the request it tried is still the failed one.
- Read bb's own files (its data dir and nvm node) right after a wake, before bb starts, so boat.dev restores them first; bounded to 60 seconds and 1.5 GiB.
- Update bb on a resumed sandbox safely when it's older than the server or its install is broken: the build bb already downloaded there goes into a fresh folder, is checked and swapped in; on any failure bb starts again and the note says what became of the old one, with a backoff. bb's own in-place update is never stopped half way: Boat waits for it (up to 3 minutes). A hung one isn't fought: a zombie `npm install` goes to the daemon repair under Needs you, and one waiting on the disk to Boat's wake retries.
- Without bb's download on a sandbox (none, unreadable, or another version), update or repair bb there from the npm registry instead: `bb-app` at exactly the server's version, fetched before bb's service stops, its version checked, installed into a fresh folder and swapped in like the download. A version the registry doesn't have, no connection or a timeout leaves bb as it was, says why on the sandbox's tasks and backs off; a broken install still goes aside for bb's setup. bb's digest of the server's build isn't written for it, so bb's setup may install the server's own build over it.
- Before bb's update from its download stops bb, and before a broken install goes aside while the server's version is unknown, look at bb's install again. One that bb repaired or updated meanwhile is kept and keeps running, and an update bb itself is running is waited for.
- Spread usage-limit reset retries that would wake a Boat sandbox to one machine every 30 seconds. On bb 0.49, decline provider retry's consent question for Boat's own chats and resume each stopped turn once itself.
- Open task chats on a sandbox in any bb project, not only Personal: before the chat opens, add the sandbox's checkout to the project as a source (never asking for the default), or reuse the project's source on that sandbox. If bb refuses, open the chat in Personal, still under its orchestrator, and say why on the task.
- Remove the sources the plugin added once no open task is on their sandbox (a review in the same workspace counts) or their machine goes, and on a sweep after a restart. Reopening a task adds its source back. Sources it didn't add, like your own computer's, and a project's last source are never deleted.
- New `bb boat sandbox wake <sandbox, task or chat id>` (the `boat_wake` tool, and the `boat-sandbox-wake` skill) brings a stuck sandbox and its chat back in one go: a paced resume within the start limit, a look at the disk, SSH login and bb there, a stop and a start for a disk that's unreadable or stuck (boat.dev's fix; forced only when nothing could be lost), login scripts off, bb's safe update, bb's service and machine back, and the chat's retry. `--dry-run` only prints the plan, `--json` the report, `--status` a running or last wake; a paid extra start needs `--allow-paid-start`. A read waiting on the disk is waited for first; a force needs a test fork that reads the snapshot fine; nothing is stopped under a running turn, or without time left to start it again. One wake per sandbox at a time, for about 25 minutes; the command waits 90 seconds, then the asking chat hears when it's done. A chat of a cancelled or closed task is never retried: before a wake brings its machine back, its pending provider retry is cancelled and its other queued messages are listed. A sandbox whose tasks are all over isn't woken without `--force-wake`. It ends with Needs you and the commands when it stops for safety. The orchestrator protocol tells orchestrators to use it instead of repairing a machine by hand.

## 0.2.8

- Recover transient npm dependency fetch failures while installing bb on a Boat sandbox: up to three attempts on the same allocation, with 30s/60s backoff, cancellation and the original setup deadline.
- Report exhausted installation retries as `bootstrap_retryable`, with no agent turn started and normal failed-dispatch cleanup.
- Leave authentication, integrity, permissions and post-install failures unchanged. This recovery does not freeze bb core's dependency graph; reproducible bb artifacts remain an upstream packaging concern.

## 0.2.7

- Retry a task chat's turn once when the provider answers Bad Request right after a steer, repeating the steer, and show it as Retrying instead of Agent stopped.
- Recover any other chat the same way, behind a new setting, Recover any chat after a steer Bad Request (on by default); on Codex, resume a goal the failure blocked.
- Send these as a new turn or not at all, so they don't run after newer messages or a stop. One exception: if bb won't remove one that it grouped with newer messages, those go out after at most two minutes, and the stale message once with them.

## 0.2.6

- Show manually created coordinating bb chats and their native child-thread activity in Today and the compact Home summary.
- Keep nested delegations together and avoid repeating Boat-managed tasks; preserve the chats' existing instructions and execution setup.

## 0.2.5

- Distinguish an agent failure from a stopped sandbox in the composer banner and offer a follow-up instead of an unrelated VM resume.
- Refresh sandbox power from bb’s host state; show unavailable or transitional states instead of assuming the sandbox is on.
- Preserve guarded memory recovery and keep historical task chats from inheriting another chat’s recovery banner.

## 0.2.4

- Keep task activity and status metadata on the current chat after a handover, so stopped or older chats do not inherit a newer chat’s spinner.
- Keep idle task rows quiet and show a static pause icon while waiting for a usage reset.

## 0.2.3

- Keep long Home questions, task names and action labels inside their rows, with an ellipsis and full details available on opening.
- Prefer authored short decision labels and keep the usage summary clear of the heading on narrow screens.

## 0.2.2

- Keep the Today, Sandboxes and Projects tabs aligned across page switches and while opening the project editor.
- Use a shared page width and consistent tab label weight so selecting a tab does not move its neighbours.

## 0.2.1

- Allow installation on bb 0.49.0; remove the unnecessary bb minor-version ceiling while retaining the SDK compatibility range.
- Check both bb 0.48.1 and 0.49.0 builds and their SDK versions in CI, plus a weekly check against the latest bb and SDK.

## 0.2.0

- Today, Sandboxes and Projects with live decisions, event history and usage.
- Native composer starters, sandbox size, snapshot and reviewer choices.
- Decision options with recommendations and Undo; nested independent reviews.
- Task panels: Overview, Reviews, Transcript and Sandbox, with measured memory.
- In-thread Merge and Ship confirmations bound to fresh source facts.
- Durable reset waits and per-request paid-start approval, including named-agent admission checks.
- Project rules, local project pairing and explicit snapshot replacement.
- Grouped settings with a two-load migration that preserves existing values.
- Optional integration with the separate Workbench sidebar.

Before updating from 0.1.x, export a private settings backup. Reload Boat once
more after updating to finish the grouped settings migration. Automated checks
use offline fixtures; they do not claim a real paid sandbox run.
