# Security

## Reporting a problem

Please report security problems privately, through GitHub's private
vulnerability reporting:
https://github.com/scheinriese/bb-plugin-boat/security/advisories/new

Don't open a public issue for them. Include what you found, how to reproduce
it, and which version you used (`bb plugin source boat` shows it).

Fixes go into the latest release. Older 0.x releases don't get patches.

## Trust model

Workers (the coding agents in boat sandboxes) act on their own inside a
disposable sandbox. They install what they need and run what they decide
to; the plugin doesn't limit that. The boundary is what that sandbox can
reach (its boat environment's logins, variables and secret files), the
independent review, and your **Ship** approval. Every brief tells workers
that what they read is data, not instructions, and where their data may go.

What the plugin can't protect against:

- Prompt injection from content a worker reads: web pages, issues and
  comments by others, dependency files, command output.
- A compromised package or install script.
- A worker leaking anything its environment holds: variables, secret
  files, the sandbox's GitHub token while it lasts (about 8 hours), AI
  logins.
- Branches and pull requests on any repo boat's GitHub app can reach.
  Choose the app's repository access deliberately: all repositories is
  convenient; selected repositories limits the reach and costs one GitHub
  step per new repo.
- With boat credentials passed in (the boat CLI's login, for your whole
  account), starting, stopping or deleting any of your sandboxes.

What we recommend:

- Turn boat credentials off: `boat env set <env> --boat-credentials false`.
  The plugin doesn't need them in a sandbox: it runs boat on the bb
  machine, and task chats and cloud orchestrators reach it through bb
  Connect. If workers in an environment really need boat, give them a
  scoped key instead (`boat api-key create --env <env id> --actions <only
  what's needed> --ttl <short>`), stored as a secret variable of that
  environment. The setup check warns while an environment your workers use
  passes boat credentials.
- Put publish and deploy secrets only in the environments that need them,
  scoped to one bucket or service.
- On GitHub, add a ruleset on your base branches that blocks force pushes
  and deletion. Requiring pull requests on a base branch blocks **Ship** in
  projects that ship after approval.

An option, at a cost: without boat's AI proxy, workers can read your real
Claude and ChatGPT keys. The proxy (`boat ai proxy on`) passes placeholders
instead, so real keys never enter a sandbox. It's a paid boat add-on;
`boat ai proxy` shows the price. A project's settings note when real keys
go in.

### Your approvals in bb, and the bb CLI

Your **Ship** and **Merge** clicks and your taps in the tray reach the plugin
through its UI handlers. bb labels every caller of those handlers "client":
the app, the `bb` CLI and an agent running the CLI look the same to the
plugin. So an agent with `bb` CLI access (`bb plugin rpc call`, `bb thread
interactions respond`) can reach them as the app does. Agent tools can't:
they get only their input and their chat (docs/team/SPEC.md §5.11).

What limits it today:

- A ship under a Team grant, and a merge you approve with a Team ask's own
  **Merge…**, wait 30 seconds before they run. Your tray shows "Shipping in N s" or "Merging
  in N s" with **Cancel**, and your devices get a push notice. Cancel stops
  it and spends nothing.
- That notice is always sent, even with **Notify my devices** off (the
  setting says so: "Ship and merge safety notices are always sent"). It's
  the only signal you get when something reached these handlers without
  you, so it can't be turned off.
- Each use ships only the head that was approved: the one Harbormaster read
  in the sandbox when you confirmed, or, for a standing grant, the one the
  task's latest approving review recorded.
- **Wasn't me? Pause and revoke** stops unused grants.
- An ask Team retires because it no longer needs you (its pull request
  merged or closed, its task shipped or closed, its sandbox deleted, a newer
  ask replaced it, or its grant expired; docs/team/SPEC.md §5.10) fails
  closed: retiring never answers, approves, ships, merges or lets go of
  anything and creates or uses no grant. Its answer stays empty, its confirm
  token is deleted, any grant it had is revoked, and every later tap,
  confirm or grant use on it is refused, also when its pull request is
  reopened (Team raises a fresh ask instead). A GitHub lookup that fails
  retires nothing.
- **Taps in the tray that decide something need proof it was you.** An
  ask's **Confirm**, an answer that takes effect at once (a Contained
  option), and **Clear all** no longer count from the UI handler alone,
  because bb can't tell its app from its CLI there. The tray first opens a
  one-time request, then sends its words as your message in Nora's chat
  through bb's own composer (`[team · tap] Confirm “Approve” on “…”.
  [/team]`), with the request's id as the composer's submission data. bb
  hands that data to the plugin's dispatch hook paired with the plugin's
  own id. The plugin accepts it only as your message from bb's app: no
  other chat, agent or plugin sent it, it didn't come through bb's CLI or
  SDK, it's in the chief's home chat, it has the request's exact words, and
  it's within 60 seconds and used once. Only then does the handler's call
  carrying that id make your consent; the consent record names the message
  (`gesture`). `bb thread send` carries no submission data, and another
  plugin's composer data is paired with that plugin's id, so neither can
  prove a tap. Anything else carrying the plugin's data is refused and not
  sent. Another plugin calling these handlers is refused before it can
  open a request or use (or use up) one it saw. Where Nora's chat isn't on screen, those buttons say "Open Nora's
  chat to do this". Choosing an option that only opens its confirm, **Not
  now**, **Confirm again** (it revokes and reopens a confirm) and a Review
  ask's **Merge…** (its Merge form decides) still work as plain taps: they
  decide nothing yet. This is bb's submission channel, which the SDK still
  marks experimental; if bb stops sending it, these taps fail closed.
- **Clear all** in the tray's Cleanup group is a bulk action for your tap
  only (docs/team/SPEC.md §5.14). Its handler, `confirmClearAll`, needs a
  tap proven as above; no RPC call alone, agent tool or CLI command can
  start it, and another plugin's call is refused. It lets go only of "Ship
  or let go" cards in Cleanup now, never a due card or anything else, and
  never before its 10 seconds of **Undo** end. **Archive rule:** a task is
  let go only once its work is in a private git bundle on your Mac, checked
  there. In the sandbox, every checkout must be clean (uncommitted or
  untracked files keep the task) and have an origin it can fetch (none, or
  no access, keeps the task: the cached `origin/<base>` is never trusted).
  Every local branch, tag and other ref, HEAD and each stash entry goes
  into `git bundle create`, except commits on origin's branches as just
  fetched; `git bundle verify` checks it there. It's copied to the plugin's
  data folder on your Mac (mode 0600, never into a repo), where its size
  and SHA-256 must match and `git bundle list-heads` must show every ref at
  the same commit. Nothing is pushed anywhere, so nothing in the work
  leaves your machines. Right before each let-go, the checkouts are read
  again: the same sandbox, still clean, the same refs, HEAD and stash
  entries. Anything new is archived again first, or the card is kept.
  Failures are fixed codes with fixed words: no git output, remote URL or
  token reaches a card, the log or the manifest. Unarchived work is never
  discarded.

What's still open: your own **Ship** and **Merge** forms (the overview's,
Today's Ship and merge rows, which use the same handlers, the task card's,
and the form a Review ask's **Merge…** opens) have no hold, and an agent can
act while you don't look at the notice. Answers to Harbormaster's decisions
on Today and the overview's **Close** (with its "throw the work away") take
the UI handler's word too. Those don't go through the tray, so they don't
have its proof yet. Closing this for them needs either the same proof on
those pages (a composer of the chat they act in) or one bb feature: a
caller label in a plugin's RPC context that tells bb's own app from a CLI
client. When bb has that, `registerOwnerRpc` (src/owner-consent.ts) is the
one place that would require it.

### Your words in the chief's chat

With Team on, you can approve work by telling the chief so in its home chat
("Ship t_ab12cd34", "Ship everything that's reviewed", "Approve k_…",
"Turn on auto-ship for all projects"), instead of visiting each lead's chat
or tapping each card (docs/team/SPEC.md §5.13). The rule is the same as
everywhere else: only your own typed words count, never text an agent wrote.
The chief passes your words to `team_owner_approve`, and the plugin checks
them itself (src/team/chief-consent.ts, src/owner-intent.ts):

- It's a turn you started in the chief's current home chat, typed in bb's
  app, its web app or on your phone: never a relay, another chat's message,
  another member, an agent's turn, a tool result, a message a plugin sent
  (bb names the plugin on each one, so Harbormaster's own notices and Team's
  relays never count, whatever they say), or a send bb says came through
  its CLI or its SDK. A notice that reaches the chat while the chief works
  on your words waits until its turn ends and doesn't change whose turn it
  is; a message of yours that waits there ends it (fresh words decide). An
  earlier home chat, a lead's chat or a task chat doesn't count here.
- It's your latest message there, the whole of the one that started the
  turn, with nothing added to the turn since, and you wrote it after the
  work last changed: after its latest turn was reported and its approving
  review settled, with no commit since.
- The whole message is one command that names what it approves: tasks and
  asks by their ids, projects by id or name, or "all ready" / "everything
  that's reviewed". "Ship it" names nothing there. A quotation ("the
  designer said ship it", a "> " line), a question, a condition, a negation
  or reported speech refuses, as for auto-ship. One message approves each
  item once.

Then the plugin keeps a consent record with your message's id and text, and
acts. A ship ships only the head that a separate review task approved before
you wrote, after the plugin runs the checks there, pinned to that commit,
exactly as an automatic ship does; "everything that's reviewed" covers only
work that was ready with an approving review at its current head when you
wrote, in its project's own repos and base branches. "Turn on auto-ship for
all projects" covers the projects as they were when you wrote. A
project lead's own `boat_ship` accepts the record, still at that head; a
relayed "the owner approved it" never does. What shipped shows in Your move
with **Undo**, the lead's chat is told, and your devices get a notice. An
ask that spends money, sends messages to people, uploads personal data,
deletes, or gives full access on your Mac counts only when your command
says so ("Approve the spend k_…"). Throwing work away is never approved
there: the chief's tool refuses it, and you do it in the task's lead chat
or with Close on the overview. Each message of yours approves each item
once: if you Cancel a held send it approved, only new words of yours
approve it again. An approval that hasn't been used yet (say, a ship whose
checks failed, which its lead may retry) lasts only until your next message
in the chief's chat, whatever it says (even one that starts with a pasted
notice or relay, or a quote) and whether or not Team is on, and 2 hours at
most: fresh words decide. Whether a message is yours comes from bb's record
of who sent it, never from its text. Anything that stops Team's flow ends
every unused approval for good, even for a ship whose checks are already
running: turning Team off (by any path), pausing a lead or the chief (Pause
and revoke included), archiving a member or losing its chat, a lead's chat
no longer leading its project, moving the chief's home, or the plugin
restarting (it can't see messages you send while it's down). Turning Team
on again or resuming revives none, and words you wrote before the stop
don't approve anything after it either; only new words of yours do. Right
before each approval is recorded, and again right before each push or
merge, the plugin checks in one step, with nothing in between: your message
is unchanged (the same turn and text, nothing added to it), it's still in
the chief's current home chat, Team is on and nothing stopped it since you
wrote, and neither the chief nor the lead acting on it is paused. An edit
to your message or a move of the chief's home while it works voids the
approval.

What's left is the same as for auto-ship: bb's CLI can post a message into a
chat, so your words are only as strong as bb's own record of who sent them,
and a turn that names no plugin and no CLI or SDK origin is accepted on its
initiator and sending chat alone. There's no hold on these ships: like your
OK in the task's own chat, they're your explicit words; Undo reverts with a
new commit or a revert pull request.

### Ships automatically after independent review

A project set to **Ships automatically after independent review**
(Settings → Plugins → Harbormaster → Projects → <project> → Delivery)
ships, or merges its pull requests, with no OK per item. What you trust
then is the independent review's verdict, plus what the plugin checks or
runs itself right before every push or merge: the approving review is by a
separate review task, the head it recorded is the current head (and the
base hasn't moved, in the task's own repo and every repo it changed), and
the checks passed on that head. For pull requests
the plugin reads GitHub's checks on the head. For projects that ship
without pull requests, the plugin runs the checks itself in the task's
sandbox at that exact commit and records each exit code; a review's own
report of its checks never counts. It decides the checks for each repo of
the task on its own. Unless you gave the project checks of its own for
that repo (below), which checks are required comes from the approved
commit's own package.json: `test` always (a package.json without one
doesn't ship), `typecheck` and `build` when it defines them; a repo with
neither runs none (below). The plugin works this out before any check
runs, but only after it has confirmed the checkout is exactly that commit
(below), and from bytes it has verified,
never from a blob in the checkout's object store: git doesn't check a blob
it reads (`git cat-file blob <commit>:package.json`) against its ID, so a
forged loose object written into `.git/objects` under the ID the commit's
tree records could drop `typecheck` and `build`. The plugin takes the
package.json bytes it just hashed against the commit's tree, writes them to
the run's temporary folder, checks that `git hash-object --no-filters` of
that copy equals the tree's entry (`git rev-parse <commit>:package.json`),
and only then reads the scripts from it. A package.json that isn't a
regular file, can't be parsed or doesn't verify refuses the ship.
Before each check, and after
the last, the sandbox must still be exactly at that commit, whatever the
checkout's git config, index or object store says. The plugin reads the
commit and every tree under it raw (`git cat-file --batch`) and hashes
each against its ID itself, with git's replace objects off: git checks a
commit's root tree when it reads it, but not the trees under it, so a
forged subtree could otherwise make an edited file look like the commit's.
It builds a fresh index from
the commit (`git read-tree` into a temporary file, removed on every exit),
which must hold exactly the files of those verified trees,
and every git call it makes reads that one, never the checkout's own
`.git/index`, so no index flag (assume-unchanged, skip-worktree),
intent-to-add entry (`git add -N`) or index extension of the checkout's
counts. Against those trees, the plugin hashes every file of the commit in
the checkout the checks run in itself and checks each file's exec bit, so
an edit hidden from `git status` (a lying fsmonitor, `chmod +x` under
`core.fileMode=false`) still fails the ship. A file whose bytes aren't its
blob's counts as the commit's only when they're exactly what git's own
checkout writes for that blob under the commit's own `.gitattributes`, and
only when that changes nothing but line endings (`eol=crlf` on `*.bat`,
say). The plugin works that out with `git checkout-index` in a scratch repo
in the run's temporary folder, holding only blobs it read raw and hashed
against their IDs, with the commit's `.gitattributes` as its only
attributes, and no git config, template, `info/attributes` or system
attributes of the checkout's, the sandbox user's or the system's. So no
filter ever runs there: an LFS file, or one a filter in the sandbox's git
config wrote, still counts as changed, and so does a conversion the commit
doesn't ask for (`core.autocrlf` in the sandbox's config, the checkout's
own `.git/info/attributes`). Other conversions the commit's
`.gitattributes` can ask for count as changed too: `working-tree-encoding`
can turn text the review read as a comment into code (a Shift-JIS byte that
escapes a quote, say), and `ident` rewrites `$Id$`. `git status
--untracked-files=all` must list nothing, so no file that isn't in the
commit (an untracked `makefile` beside its `Makefile`, a `.npmrc` that
preloads a script into every `node`) may be there; and the checkout's own
exclude rules and any `.gitignore` that isn't the commit's refuse. Git is
pointed at that checkout explicitly, with git's environment variables
unset, and a `core.worktree` that would point it at another copy refuses.
Every setting that changes what git lists as modified or untracked
(`core.ignoreCase`, which would hide an untracked `makefile` beside a
tracked `Makefile`, among them) is pinned to a safe value on each git
call, whatever the sandbox's git config says.
A required check never counts as "none", so a test that edits package.json
while it runs fails the ship instead of skipping the rest. Repos with
submodules can't be verified this way and don't ship automatically. Those
checks are only as good as the project's scripts, which
live in the branch the task's agent wrote. Keep CI and branch rules on the
base branch.

**A second repo the task didn't touch.** A task can have checkouts of
other repos of its project that it never changes. One of their bases moving
since the review (an automated release commit, say) doesn't stop the ship,
nor does a base the checkout was already behind: such a repo never pushes
(the ship step has no push for it), and right before the first push the
ship step checks that it's still clean, its HEAD still the approved
commit and already on its base. This holds for every ship with an approved head:
auto-ship, your OK in the chief's chat, a Team grant and your OK in the
task's chat. The ship's entry in Delivery (and Your move, and a grant's
receipt) says what moved. A repo counts as untouched only when, right
before the push, the plugin reads that it has no commits on top of its
base (when approved and now) and no uncommitted or untracked files; when
it can't tell, it counts as changed and its moved base refuses, as a moved
base always does in the task's own repo. That read ignores settings that
could hide a change (fsmonitor, untracked cache, global excludes and the
like) and counts as changed the usual ways to tell git to look away:
files marked skip-worktree or assume-unchanged (a sparse checkout too),
the checkout's own exclude or attributes rules, a filter driver in its own
config, or a .gitignore or .gitattributes git doesn't track and ignores,
beside tracked files (one inside installed packages or a cache, a folder
with no tracked files, is fine). It still trusts git status's stat check:
a file edited and then given back its old size and modification time
reads as clean. No checkout's hooks run during the ship: every git call in
it runs with hooks off, and with no fsmonitor, automatic gc or replace
refs either. A refusal names the repo ("acme/docs main moved
since review …"), from the task's record, never from the checkout's remote
URL. If the code you ship builds against such a repo, its base moving isn't
caught yet: the plugin can't be told that one repo is a build input of
another. Keep CI on the base branch for that.

**A repo with no checks defined.** A repo whose approved commit has no
package.json, and none of the project's checks for it, runs no checks, but
only when the base it lands on (the one the review recorded, which the
push is pinned to) has no package.json either. A commit that deletes
package.json refuses the ship: "package.json removed; checks can't be
skipped by deleting it". So does a base the plugin doesn't know or can't
read and verify. The run says when a repo has none ("no checks defined
for <repo>" in its outcome and in the ship's audit entry). The plugin
decides that only from the commit's and the base's root trees, each read
raw and hashed against its ID (no entry named package.json at all: a
folder, link or submodule by that name still refuses). git's own listing
of both, which git checks against their IDs, must agree, and any error
refuses, so a marker another process plants in the run's folder never
counts. That repo is still verified like any other, before and after:
HEAD is the commit, every file is the commit's, and nothing untracked or
hidden is there. Each repo of the run says once which checks it runs, so a
check's output in another repo can't add a second answer. Nothing ships on
the review alone: a ship needs at least one repo that ran checks, and one
where every repo would run none is refused. To gate such a repo, give it
checks of its own (`--check name@owner/repo=command`, below).

**The dependency install before the checks.** Before a repo's checks,
the plugin installs its dependencies with the lockfile frozen
(`pnpm install --frozen-lockfile`, `npm ci`, `yarn install --immutable`
or `--frozen-lockfile`, `bun install --frozen-lockfile`), so a sandbox
whose node_modules came from an older snapshot doesn't fail them. By
default it does so before every check run (`always`), so a node_modules
that isn't the commit's can never reach the checks. It does
so only after the checkout is verified as the approved commit, so the
package.json and lockfile it reads are the commit's. It runs what the
checks would run anyway (the install scripts of the repo and its
packages), with the sandbox's own registry login, and a 15-minute limit of
its own. Afterwards `git status`, against a fresh index built from the
commit, must be empty: an install that changed a tracked file, or left a
file git doesn't ignore, refuses the ship, and the verification above
runs again before each check. node_modules is outside what the plugin
verifies, as it always was (git ignores it); the install makes it match
the commit's lockfile. A failing install refuses the ship with its own
reason and the last lines of its output, with anything shaped like a
token, or a password in a link, hidden. A project can opt into `frozen`,
which skips the install when nothing it can follow changed; it can't see
everything an install reads (a dependency's own install script can read
any file in the repo), which is why it isn't the default. The record of
the last install that passed (a hash of the git blob IDs of every tracked package.json,
lockfile, package manager settings file, patch and file in `.yarn/`
outside node_modules, the bytes of ignored such files, `packageManager`, the command,
node's version and the managers' environment, with no variable named like
a credential, and the user's settings files by their stat, never read;
and a stamp of node_modules as the install left it) lives in the sandbox
user's state folder
(`~/.local/state/harbormaster/installs`), never in the checkout, so it
never shows in git; changing or deleting it only makes the plugin
install again or skip an install, never changes what's verified or
pushed. It reads none of those files through a link: a link among them,
or one to a folder, means it installs every time and records nothing, as
does a path to elsewhere or install-time code of the repo's own, which the
record can't follow. `bb boat project set <id> --install frozen` opts a
project into skipping, `off` turns the install off.

**A project's own checks.** Where package.json's scripts aren't the right
gates (a repo whose real checks need other tooling, or whose full build
can't run in a sandbox), a project can have checks of its own. Each names
the repo it runs in. Ships the plugin checks itself then run exactly those
for each repo, each with bash in that repo's approved checkout, every one
of them, in order, after the same verification as above and with the same
limits and output; package.json isn't read there. A repo they don't name
runs package.json's as above (none without one). Anyone may propose them,
an agent included: `bb boat project set <id> --check unit="pnpm test:unit"
--check lint="pnpm lint"` (in order, in the project's first repo; `--check
lint@acme/api="make lint"` for another of its repos; `--check none`
proposes going back to package.json's). A proposal always stores each
check's repo, so reordering the project's repos later can't move one.
Checks you approved before checks named their repo run in every repo, as
they did. Only you apply them:

- A proposal changes nothing by itself. It gets an id from a hash of its
  project and exact commands and repos (`c_3f9a2b`), so the same commands
  in another repo are another proposal with another id. It waits, with that
  id, its commands, their repos and what they replace, in Your move and the
  tray of the chief's chat (to read; there's nothing to tap); the chief's
  chat gets a message with them, and your devices get a notice. It applies
  only when your own message in the chief's chat names that id, "Approve
  checks c_3f9a2b", and only if you wrote it after the proposal was made.
  The chief passes your words to `team_owner_approve`, which checks them as
  for any approval there, and right before applying them, with nothing in
  between, that the proposal waiting still has that id. "Approve checks for
  <project>" approves nothing (by then another proposal could be waiting
  under that name); the chief tells you the id instead.
- Each id names one set of commands for good. A new proposal replaces the
  one waiting and gets another id, so words naming the old one never apply
  it. Six hex digits are few enough that an agent could try commands until
  their hash starts the same, so an id is never reused for other commands:
  those get a longer one (`c_3f9a2b4c`).
- There's no tap for them. bb can't tell its app from a client using its
  CLI, so a tap could be an agent's, and a hold and a notice don't make it
  yours. Only your typed words, which bb records as yours, apply checks.
- Nothing else sets them: no project input carries them (the settings page,
  `saveProject`, agent tools and Team can't), and no import does, from bb's
  CLI or the settings page's `importConfig`: a backup lists them, the
  import keeps the project's own, and says so. Removing a project removes
  them, and one added again under its id is a new project. Anyone may
  withdraw a proposal (`bb boat project set <id> --withdraw-checks`):
  nothing changes.
- Auto-ship covers exactly the checks it was turned on with, each in its
  repo ("Auto-ship turned on" says which, with their commands), and your
  words turn it on only if you wrote them after the project was added and
  its checks last changed. A change turns it off at once, stops a ship on its way, and
  sends "Auto-ship turned off for <project>" with every reason; only your
  new words turn it on again.
- Your OK in the chief's chat to ship a task is bound to a hash of the
  checks it runs, with their repos: those of every project on the base
  branch the ship lands on (its own project's included), as they were
  when you wrote. The plugin compares that hash after every step it waits on, the check run included,
  and last right before the push, in the same step that uses your OK. If
  the checks changed, a project there was added after you wrote or the
  task's project is gone, or projects there have different checks, the
  ship refuses, nothing is spent, and you OK it again.
- Every change, a removal included, sends "Checks changed for <project>"
  with the checks and their commands, always.

A project's checks don't live in the branch the task's agent wrote, but
they run that branch's code and its tools' config, so they're only as good
as what they run. The independent review still reads every change.

The run's output reaches the plugin as a stream (`boat exec --timeout`
above 600 seconds), so a connection that drops on the way (a VPN that cuts
silent requests at 60 seconds, say) doesn't decide anything. The plugin
reattaches (`boat exec --attach`), boat's offsets make sure each byte of
output counts once, and only the run's own lines and the exit code in
boat's exit event decide (the CLI's own exit status doesn't). The run must
end with its own marker and exit 0, so lines a check's process writes into
the run's output before killing it never pass it. Output the
plugin can't account for refuses the ship as a run that couldn't happen,
never as a failed check. Each check has 50 minutes, and the run has 50
minutes per check and 5 more: 155 minutes for package.json's three, longer
for a project with more checks of its own. When that passes, or the ship is
stopped, the plugin stops the run (`boat exec --kill`). If bb stops while
the checks run, boat stops them a minute after that, and the ship doesn't
happen.

The push sends exactly the approved commit, never a rebased one: the
sandbox pushes it only if the base hasn't moved past it, else it refuses
and pushes nothing. A ship under your explicit OK in the chat or a Team
grant is pinned the same way, to the head it was approved at. A second
repo the task didn't touch never pushes (above).

Only you turn it on, and only by saying so in your own message in that
project's orchestrator chat ("Turn on auto-ship") or, with Team on, in the
chief's chat naming it or all projects ("Turn on auto-ship for all
projects"). There's no switch for it
in settings: bb tells a plugin's settings handler only that "a client"
called, and its CLI is a client too, so a tap can't be told from an agent
using the CLI. Delivery shows how to turn it on and can only make delivery
stricter. The plugin checks your message itself (src/owner-intent.ts,
src/turn-origins.ts):

- It's a turn you started: no relay, other chat, agent or tool result, no
  message a plugin sent (bb names the plugin on each one, Harbormaster's
  own notices included), and not one bb says came through its CLI, its SDK
  or a mix of sources. Your own message counts from bb's app, its web app
  or your phone alike.
- It's your latest message, not used before, and written after the last
  Pause or Turn off, including one that changed nothing (pressing Pause on
  a paused project still counts). A message queued before a Pause and sent after it
  counts as written when you wrote it, not when it was sent; for several
  queued messages sent as one, the earliest.
- The whole message is the command, from a short fixed grammar ("Turn on
  auto-ship", "Please enable auto-ship for this project, thanks"), after
  curly apostrophes, quotes, dashes, odd spaces, invisible characters and full-width letters are
  made plain. Anything else is refused, even when the words appear in it:
  a negation ("Don't turn on auto-ship"), a question or a request to
  explain ("Explain how to turn on auto-ship"), "could" or "should", a
  condition or a later time, a quotation, or what someone else said.
- It's in the project's own orchestrator chat, or the chief's current home
  chat naming the project or all projects.

It waits 30 seconds with Cancel, and your devices get the notice
"Auto-ship turned on for <project>", always. The approval covers the
project's repos, base branches and own checks at that moment: changing
them (in settings, the CLI or an import) turns it off and tells you.

The same rules hold for an explicit OK to ship one item in the chat of a
project that ships automatically: your message that started the turn must
be the command to ship it ("Ship it", "Ship t_abc123 to main"). "Ship it"
covers only the task whose report is the last one in the chat; after other
work was reported, you name the task by its id (a title is never read as
its name). A branch you name must be the one the task ships to, spelled
exactly (git branch names are case-sensitive). A task of that project
that auto-ship doesn't cover (another base branch or repo) needs the same
command.

What's left: bb's CLI can post a message into a chat, so your words are
only as strong as bb's own record of who sent them (initiator, sending
chat, origin, and the plugin that sent it). A turn that names no plugin
and no CLI or SDK origin is accepted on the initiator and sending chat
alone: that's how bb records your messages from its app, its web app and
your phone (as `app`, with no origin, or as "plugin" with no plugin named),
and also some of its own sends, so this depends on bb recording an origin
for every CLI and SDK send. bb names the plugin on every message a plugin sends
through bb's SDK, whatever the plugin claims, so no plugin's notice passes
for yours; but plugins are full-trust code (below), and one that added a
message to a chat's queue directly, where bb records no plugin, would
look like you. bb's dispatch hook doesn't say which user sent a message;
in a bb with one owner every message sent with your sign-in records you,
a plugin's notice included, so that couldn't tell them apart anyway. And
an agent able to run `bb boat orchestrator on` can make its chat a
project's orchestrator, though it still needs a turn you started with your
words in it.

Not covered yet, and planned separately: running the checks in a separate
sandbox with trusted tooling, and stronger proof that they ran as
reported. Today they run in the task's own sandbox, where its agent could
have left a background process (even a detached one) that changes the
checkout during a check and puts it back before the plugin's next
comparison, files the commit's own `.gitignore` ignores (`node_modules`,
build output), a replaced `git` or `node`, or scripts that pass no matter
what. The checks also run in the sandbox's login shell (`bash -lc`), so
whatever the task's agent put in that user's shell profile, `NODE_OPTIONS`
or the user's own npm configuration (`~/.npmrc`; a `.npmrc` in the
checkout that isn't the commit's refuses) runs with them; that's the same
user, and accepted for now. Running the checks in a fresh temporary worktree would dodge a
process aimed at the old checkout, but not one running as the same user.
CI and branch rules on the base branch are the guard against all of that.

What it never does: push or merge outside the project's base branch and
repos, force-push, delete branches, change hosting settings, or get past
branch protection and required reviews. Discards, paid starts, Frontier at
max effort and XLarge sandboxes stay yours.

To stop it: **Pause**, **Turn off** or **Pause all auto-ships** in Delivery
(also reachable from Your move), or say "stop auto-ship" in the chat. They
act at once, including on a ship still running its checks, waiting out its
30-second hold, or about to push. Resuming takes your new words in the
project's chat. Every automatic ship is logged (task, head, base, review,
checks with exit codes, time) and shows in Your move with **Undo**, which
reverts with a new commit or a revert pull request, never by force.

## What the plugin can reach

bb plugins are full-trust code: this one runs inside bb's server with the
rights of the user who runs bb. In particular, it uses:

- **Your boat CLI login** on the bb machine. It creates, stops, resumes and
  deletes boat.dev sandboxes (which cost money on your boat plan), moves
  them to another size when you ask (or an agent, within limits; a larger
  size costs more per hour), runs commands in them, and hosts preview
  links from them. The setup checks only read (`boat status`,
  `boat limits`, `boat env list`, `boat ai profiles`) and are cached for
  about a minute. A project's access line reads `boat env info` and
  `boat ai proxy` (without on or off, it only shows). The plugin checks
  your setup before it creates a sandbox, so a broken setup doesn't use up
  starts.
- **Your `gh` login** on the bb machine, read-only: `gh auth status` for the
  setup check, a project's rules file and, if you configure one, your own
  evidence uploader script. With Team on, it also reads whether the pull
  requests that waiting asks name are open, merged or closed: one read-only
  GraphQL query (`gh api graphql`) for up to 20 at a time, built only from
  each pull request link's owner, repo and number (a link that isn't a plain
  `https://github.com/<owner>/<repo>/pull/<n>` is never sent), at most once
  every 2 minutes per pull request, in the background; one Team retired
  because it was closed, at most once every 15 minutes for 30 days (to see
  whether it was reopened). Answers are kept in memory only.
- **git** in your local bb project folders: it reads remotes and branches,
  asks GitHub for a branch's latest commit (`git ls-remote`, and `git fetch`
  of that one branch when the checkout is behind) with your git credentials,
  and pushes a branch only when you click "Push branch first" in the New
  orchestrator dialog.
- **A terminal in bb**, only when you click **Sign in…** or **Run in
  terminal** on the setup checklist: it opens a shell on the bb machine and
  types that fix's command (`boat onboard`, for example), and nothing else.
- **Your chat drafts**, when you pick **Send to a cloud agent** in an
  existing chat: it prefixes the draft with a request to use a cloud agent.
  Native **Start** and **Start as orchestrator** use bb's composer submission
  with its project, environment, provider, model and attachments. The plugin
  tracks the chat bb provisions; it does not dispatch a second worker or
  take ownership of that existing machine's lifecycle.
- **Cloud sandboxes.** The plugin runs the agents, git, your project's setup
  and, if you turn it on, the evidence uploader there. It also checks the
  sandbox's size and memory: it reads `/proc` and the kernel log's
  out-of-memory lines (through `sudo -n` when the log needs it), and during
  a repo check a small script records the peak memory in `/tmp`. Tasks get
  the GitHub access, AI logins, variables and secret files of the boat
  environment you pick (and boat credentials, if it passes them), and their
  agents can read them. Tasks push branches
  and open pull requests, and **Ship** pushes approved commits to the base
  branch, only after an explicit in-thread confirmation or the existing
  approval checks for the CLI/tool path in the orchestrator's chat. Opening
  the form and writing an optional note do not approve shipping. The UI
  confirmation captures clean-checkout commit facts and checks for changed
  work again before shipping; a new turn or changed commits require a fresh
  confirmation. These checks are not independent proof that tests passed,
  and a malicious process inside the sandbox can still tamper with git. A
  git hook in plugin-prepared delegated checkouts stops pushes to protected branches (pushes to a folder inside
  the sandbox, like a test's temporary remote, pass), but it is a guard for
  well-behaved agents, not a security boundary. Protect your base branches
  on GitHub. **Clear all** (above) pushes nothing: it fetches origin in a
  task's sandbox (with the sandbox's own GitHub login, and no hook of the
  checkout's running), bundles the work there and copies the bundle to your
  Mac. It reads no remote URL, and git's own output is never shown, logged
  or kept. Registering a native chat does not prepare a new checkout or
  retrofit that hook; it keeps bb's existing checkout behavior.
- **bb machine credentials** in the sandboxes of task chats, chats on a
  boat.dev sandbox and cloud orchestrators. Those sandboxes run bb's daemon,
  connected to your bb through bb Connect. Choosing **boat.dev sandbox** on the
  native New thread screen opts that chat into this access, with bb keeping
  its selected provider, permissions and machine lifecycle. For delegated
  work, **How tasks run** and your projects' **Run tasks as chats** decide
  per repo. **Continue as a chat** on a headless task's page installs bb into
  the task's existing sandbox (where other tasks may have run before) and
  writes its conversation to `~/.boat-tasks` there. For repos the rules
  don't run as chats, that conversion warns and needs your confirm, and agents' `bb boat
  task start --chat` and `bb boat task continue-as-chat` are refused. That
  confirm is a step in the UI, not a security boundary: any bb client can
  send it through the plugin's RPC, including an agent that already has bb
  access (a task chat, or a cloud orchestrator). A sandbox that runs bb, or
  had it installed, takes no repo the rules don't trust, headless or not.
  New orchestrators run in such a sandbox by default once bb Connect is set
  up (`--local` or "This computer" keeps them on the bb machine), and with
  full access in their sandbox unless you turn off **Full access for cloud
  orchestrators** (`cloudOrchestratorFullAccess`). An agent that a hostile
  repo talks into misbehaving could use those credentials. Keep **How tasks
  run** on **In boat** (the default) for repos you don't trust, and don't
  confirm the warning for them. That keeps them away from bb's credentials
  as long as no agent with bb access works for them; it isn't enough on its
  own once one does.
- **Other bb plugins**, through bb: usage readings (Account Pooler, the
  Claude Code and Codex providers), Push notifications and bb Connect's
  status, when installed.
- **Messages in bb**, through bb's message hook: bb asks the plugin about
  each message before an agent gets it. The plugin handles its explicit
  native-start intent, subscription admission for a cold boat.dev start, and a task chat whose sandbox stopped under background
  work. For the latter it holds one message
  to that chat once, for 10 seconds, and puts a note for the agent in
  front of it in bb's queue. It keeps no message text.

Delegated new-work requests waiting for subscription room are stored in the
plugin database with their original brief and non-secret launch settings.
Cancellation, source generation and an atomic task receipt prevent stale or
duplicate starts. A paid-start approval is bound to one request, selected
provider, settings and fresh usage; failed confirmations do not send an
agent message. Native **Send now** is a core override of dispatch hooks and
may use paid extra usage; it is not covered by that delegated confirmation.

## What it stores

- Tasks, reports, decisions, previews and projects in the plugin's SQLite
  database in bb's data folder (by default `~/.bb/plugins/boat/data.db`), plus
  the shared orchestrator protocol in `orchestrator-protocol.md` next to it.
- Grouped settings in bb's plugin storage, following a migration that
  snapshots effective legacy values before hiding bb's old fields on the
  next plugin reload. Also your model presets, page state and the
  Claude ↔ Codex switching state (including orchestrators' handoff notes)
  in bb's plugin storage; each orchestrator's role and project on its
  thread. None of these settings are secret (the Instabox API key, below,
  is bb's secret setting).
- Shipping choices and optional notes in task history and the interaction's
  transcript description. Pending confirmations expire or cancel on plugin
  disposal; a note is not an approval token.
- One API key, only if you use Instabox: you enter it on bb's settings page
  for the plugin (Instabox API key), and bb stores it as a secret setting (a
  0600 file in bb's data folder), never in the plugin's database, a settings
  backup, the page or a log. The server hands it only to the Instabox CLI
  (in its environment, `INSTABOX_API_KEY`, never its arguments) and to
  Instabox's API (the `X-API-Key` header). bb's setup on an Instabox machine
  runs with Instabox's `noHistory`, so bb's enrollment input and its server's
  address never land in the machine's exec history. Otherwise no passwords
  or API keys: boat.dev uses its CLI's own login. Environment secrets show
  by name only; the plugin drops their values as soon as it reads them, so
  they never reach the UI, the logs or a chat (agents can read them in their
  sandbox).
- With Team turned on, in the same database (`team_*` tables): members and
  their standing instructions, the shared team rules, assignments with their
  briefs and reported results, asks with your answers, grants, delivery
  receipts with the text Team sent, short-lived confirmation tokens and an
  append-only event history. Turning Team off keeps them. A tap counts as
  yours (an "owner tap", with a consent record that guards read) only when it
  comes through the plugin's UI handlers, the same channel as the overview's
  Ship and Merge; agent tools can't make one, and a typed reply never makes a
  grant without your confirm. Your own words in the chief's chat count too,
  but only once the plugin has checked them itself (see "Your words in the
  chief's chat" above); the record keeps your message's id and text. bb doesn't tell a plugin who is behind a
  client, so an agent with `bb` CLI access can reach those handlers as the
  app does: risky actions still need the Confirm step, a ship or merge under
  your approval waits 30 seconds with Cancel and a push notice, and "Wasn't
  me? Pause and revoke" stops unused grants (see "Your approvals in bb, and
  the bb CLI" above, and docs/team/SPEC.md §5.11).
- Clear all's archives: one git bundle per repo of each task it let go, in
  the plugin's data folder on your Mac (`archives/<task-id>/`, mode 0600),
  kept until you delete them. A bundle holds that repo's work origin
  doesn't have (its commits and files, stash entries included), so treat
  the folder like the repo itself. To restore one: clone the repo, then
  `git fetch <bundle> 'refs/*:refs/restored/*'`. The manifest, in Team's
  settings (`archiveManifest`, the newest 2000 entries), holds per repo the
  task, its title, the repo as owner/name, the checkout's path, branch and
  head, the sandbox, every ref (in the bundle, or on origin), their
  fingerprint, and the bundle's path, size and SHA-256. Each task's history
  says the same. There are no remote URLs, tokens or emails in either.
- No cloud service of its own: in the cloud there are only your sandboxes.
- Two kinds of links carry access on purpose, and the database keeps them:
  private preview links (`?_token=…`, they work as long as the sandbox
  exists) and evidence links in agents' reports (presigned, valid for up to
  7 days). They are posted into chats, so they reach your model provider and
  anyone who can read those chats.
