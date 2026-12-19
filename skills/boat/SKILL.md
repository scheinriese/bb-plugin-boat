---
name: boat
description: Use Harbormaster to run coding agents (Claude Code or Codex) in boat.dev cloud sandboxes with the `bb boat` CLI — check the setup, start tasks, request reviews, send follow-ups, inspect sandboxes, and close work. Use when the user asks to spin up a cloud sandbox or cloud agent, delegate coding work to the cloud, check on boat / Harbormaster tasks, or clean up sandboxes.
---

# Harbormaster: cloud agents

The Harbormaster plugin runs Claude Code and Codex in boat.dev
sandboxes, on the user's boat plan and their Claude and ChatGPT
subscriptions (connected in boat.dev). Everything goes through `bb boat …`,
which runs the user's signed-in `boat` CLI on the bb server's machine, so it
works from any chat, local or cloud. If you're an orchestrator with `boat_*`
tools, use the tools instead (see the `boat-orchestrator` skill).

With the optional Harbormaster CLI companion installed, `bb harbor …` forwards
to the same handler and state. All `bb boat` examples still work; the companion's
help uses `bb harbor`. `bb harbormaster` is not registered. If another plugin
owns `bb harbor`, use `bb plugin run harbor …` to reach the companion explicitly.

Projects can also run on Instabox. Linux GitHub tasks there need an org proxy
Secret named `GH_TOKEN`, scoped to both `github.com` and `api.github.com`.
`instaboxSecrets` (Advanced settings) defaults to `all`; use `none` or
comma-separated names to change the selection. GitHub work requires
`GH_TOKEN` in that selection. The plugin checks metadata before renting
and refreshes older machines missing the placeholder before repo prep.
Enter token values only in Instabox's dashboard or its secure CLI prompt,
never in chat. Setup and permissions: [settings](../../docs/settings.md#sandbox-providers).

Instabox Macs use **GitHub token for rented machines** from bb secret settings
and the selected agent's Account Pooler route through bb Connect. Org Secrets
are Linux-only; do not apply them to macOS. Preparation installs the Mac tools
before repository checkout and enrolls the daemon over private exec stdin.

Mac tasks also have **Your Mac** (`ownmac`), off by default: an isolated macOS
VM or a separate standard user reached through an SSH Host alias. The bb
server's own login on the same machine is always refused. An admin is allowed
only inside a detected VM. Setup, power and login remain the owner's choices;
the plugin never wakes the Mac or changes those settings. New starts need
mains power, a logged-in execution session, 6 GB free memory and a free task
slot (default 1). Running work is not moved or killed when availability changes.

Automatic Mac routing prefers Your Mac, existing monthly capacity, a held rental,
then a new rental. Explicit Scaleway or Instabox Runs-on choices take precedence.
A new rental shows its live cost and waits for the owner's choice;
never approve it yourself. Inspect options with `bb boat task rental-options <id> --json`,
refresh with `--refresh`, or select a current `--quote <quote-id>` on the same
zero-turn request. These operations never rent a machine or change Runs on.
The `boat_rental_options` tool has the same read, refresh and selection path;
show its returned task card so the owner can approve the exact cost there.
Rental approval is separate from any paid Claude approval.
If the provider allocated a Mac but its linked zero-turn task failed admission,
do not approve another rental or use generic retry. Inspect the existing task
and machine. The supported recovery is
`bb boat task recover-mac <failed-task-id> <existing-machine-id> --user-approved --json`,
only when the user requested that same-machine start. It validates the original
approval and current paid lease, preserves the provider release schedule, and
refuses uncertain or partially started work. It cannot create, resume or extend
a physical lease. Ambiguous legacy ends refuse basic recovery. A narrow legacy
deletion just after failed admission has an explicit `--adopt-legacy-lease`
evidence path: verify the same physical lease and owner intent, preserve the
original end, and count the existing minimum once. Never invent proof or approve
another rental. See [recovery details](../../docs/allocated-mac-recovery.md).
If that same recovery failed during setup before any task chat, host, repository,
prompt or worker turn was assigned, the basic recovery command can continue the
same task using its existing reservation and adoption. Do not repeat legacy
adoption proof. The same lease, remaining paid time and original intent must
still pass every recovery check.
Waiting tasks that never started can resume when
Your Mac returns. Never blindly replay work after a disconnect. Close/cancel
removes task credentials and revokes proxy access. A failed check automatically
pauses new starts until the read-only **Check again** passes; the owner can
copy the exact manual steps, with no one-click removal. See
[Your Mac setup](../../docs/settings.md#your-mac). Internal tool and CLI names
remain `boat_*` and `bb boat`.

Test connection pins the alias and Mac account identity. A change posts a timed
notice addressed to the owner. Agents must not run Test connection or change
Your Mac settings. The owner must re-test in Settings; use the next approved
route meanwhile. Resolved changes do not notify later orchestrators.
Inside a VM, power checks read the guest and may miss a host on battery;
the owner must keep the physical host on mains power.

## Words to use with the user

One word per idea:

- **task**: one piece of work: an agent in a sandbox, with a short id like
  `t_1a2b3c4d`. Roles: `implement` (works on its own branch, pushes, opens a
  draft pull request; in projects that ship after approval it only
  commits), `review` (an independent review), `custom` (anything else, like
  a check or a plan).
- **agent**: Claude Code or Codex.
- **sandbox**: the boat machine a task runs in.
- **project**: GitHub repos with their base branches, plus a boat
  environment. The user sets them up.
- **orchestrator**: a chat that plans and coordinates tasks for one
  project.
- **task chat**: a task the user can open as a bb chat ("How tasks run"
  set to chats, Run as a chat in New task, or Continue as a chat on a
  headless task's page). Otherwise a task runs headless in boat, and the
  user follows it on the Cloud agents page.
- **model preset**: Light, Review, Build, Deep or Frontier (`--tier`).

Don't say worker, slot, tier, relay or usage window to the user. Say task or
agent, room for a sandbox, model preset, Claude ↔ Codex switching, usage
limit.

## Setup problems

- When a command fails with `setup_required`, `unauthorized`,
  `provider_not_configured` or `boat_not_found`, run `bb boat doctor` and
  give the user the fix it prints for each problem. It never starts a
  sandbox, and exits 1 when something required is missing.
- Signing in (`boat onboard`), plans and agent logins are the user's to do:
  tell them the fix, don't run it.
- To check that everything works, `bb boat task start --test` starts a small
  task with no repo that changes nothing: it reports the sandbox's OS, Node
  and git versions and whether GitHub access works. It costs one sandbox
  start and a minute or two of a Small sandbox.

## How tasks report back

The chat that started a task gets a `[boat]` message when the task's turn
ends. Don't poll: end your turn and react to the message. Finished work also
shows under Ready to review on the Cloud agents page.

Idle sandboxes stop on their own, and resume on the next follow-up; their
files and the agent's conversation survive.

When a turn ran out of memory, the `[boat]` message says so and names the
next size up (see Sandbox sizes).

## Task chats and headless tasks

- `--headless` on `task start` works everywhere (quick checks nobody opens),
  except in a sandbox that runs bb for a repo the rules don't trust
  (`untrusted_sandbox`: use a new sandbox).
- `--chat` only when the user asked for a task chat, and only for repos in
  a project with Run tasks as chats on (or, with How tasks run set to As
  chats everywhere, any repo not in a project with it off). On
  `untrusted_repo`, don't retry and don't work around it: tell the user the
  hint. A task chat's sandbox can reach their bb, so they decide (Run as a
  chat in New task on the Cloud agents page, or a project). It needs bb
  Connect: on `connect_required`, give the user the fix.
- `bb boat task continue-as-chat <id>` moves a headless task into a task
  chat when the user wants to talk to its agent: bb on its sandbox and a
  chat with the same agent (about a minute). It needs a finished turn and
  bb Connect. Same trust rule; for other repos the user uses Continue as a
  chat on the task's page.
- Never call the plugin's RPC (`bb plugin rpc …`) to start or move chats.

## Agents

- "Coding agents" (`agents`) is Auto-detect by default: the plugin uses the
  agents connected in boat.dev. With one agent, every task and review uses
  it; don't ask for the other one.
- With both, tasks start on the "Agent for tasks" setting, and reviews on
  the other agent. When a task's agent is near its usage limit, a
  follow-up goes to the other agent on its own, and so does a review when
  the agent picked for it is (the task history says so; the user can turn
  this off). Pass `--agent` only when the work needs that agent: naming
  one (or a model, or an effort level only one agent has) turns this off.
- `agents_at_limit` means every agent the user has is near its usage limit.
  Tell the user and wait for a reset (`bb boat relay status` shows usage).
  The error and the task history say which window ran out and when it
  resets; a 5-hour limit doesn't touch the weekly one, so it doesn't mean the
  agent is out.

## Costs: ask before starting many at once

Each task uses sandbox time on the user's boat plan and agent usage on their
subscription. Ask the user before you start more tasks at once than
"Tasks at once before asking" allows (`tasksBeforeAsking`, default 5; 0:
never ask), unless they asked for more. "Sandboxes at once"
(`maxActiveSandboxes`, default 3) caps how many run; `bb boat status` shows
both and the room left.

## Sandbox sizes

Small (2 vCPU, 4 GB, half rate), Default (4 vCPU, 8 GB), Large (8 vCPU,
16 GB, double rate) and XLarge (16 vCPU, 32 GB, needs a bigger boat plan).
New sandboxes use the project's size, else the "Default sandbox size"
setting (`machineType`); pass `--type` only when the work needs another
size. Agents are told their sandbox's size.

- To find the right size for a repo, start a check with
  `bb boat task start ... --type large --measure-memory`: the finished task
  shows its peak memory and a recommended size.

- Out of memory: continue on the size the `[boat]` message names with
  `bb boat task followup <id> --type <size> --message "…"`. It moves the
  sandbox and continues: files stay, running processes and previews stop,
  other open tasks on it move too. Or ask the agent to run fewer tests at
  once. Tell the user a larger size costs more per hour.
- From a chat, `task followup --type` and `sandbox resize` move a sandbox
  only one size up, and only after its task's latest turn ran out of
  memory or came near the limit. Anything else (a smaller size, two sizes
  up, a sandbox another chat's tasks share) needs the user's OK first,
  then `--user-approved`.
- XLarge always needs the user's OK (`--user-approved`):
  `task start --type xlarge`, a move to XLarge, and
  `project add|set --size xlarge`.

## Commands

| Command | Use |
| --- | --- |
| `bb boat doctor` | Check the setup: boat CLI, sign-in, plan, agent logins, environment, boat login in sandboxes, GitHub, bb Connect. Read-only |
| `bb boat status` | Setup summary, plan, room for sandboxes, open tasks |
| `bb boat task start --test` | The test task (no repo, changes nothing; `--agent codex` to test Codex) |
| `bb boat task start --title "…" --brief "…" --tier build --reason "…"` | Start a task on this chat's project (repo, base branch, environment come from it). The model preset (`light`, `review`, `build`, `deep`, `frontier`) picks model and effort for the agent. Add `--project <id>`, `--repo owner/name`, `--agent codex`, `--effort`, `--model`, `--branch`, `--base`, `--role review`, `--sandbox <id>`, `--type small`, `--context-from t_…`, `--headless` (or `--chat`, see Task chats) |
| `bb boat task start … --brief-file brief.md` | Long briefs from a file on your machine |
| `bb boat task review <id>` | Independent review of a task's work, by the other agent by default |
| `bb boat task followup <id> --message "…"` | Next turn in the same conversation (`--agent codex` switches to the other agent at the same preset, `--tier deep` changes the preset, `--steer` redirects a running turn, `--evidence-only` only asks for uploads and needs no message, `--type large` moves its sandbox to another size first; see Sandbox sizes) |
| `bb boat task show <id>` | Status, pull request, branch, sandbox, the agent's report, history |
| `bb boat task transcript <id>` | What the agent did step by step |
| `bb boat task list [--mine] [--all]` | Tasks |
| `bb boat task interrupt <id>` | Stop the running turn |
| `bb boat task continue-as-chat <id>` | Move a headless task into a task chat (bb on its sandbox, a chat with the same agent; follow-ups then go there) |
| `bb boat task close <id> [--cancel] [--keep-sandbox]` | Finish a task; deletes its sandbox unless shared. Unshipped work (projects that ship after approval) is refused unless the user said to discard it (`--discard`) |
| `bb boat task ship <id>` | Projects that ship after approval: push the task's commits to its base branch. Only from the task's orchestrator chat, after the user said so there |
| `bb boat preview list` / `preview wake\|extend\|stop <id>` | Previews agents left running (private links), and bringing a sleeping one back |
| `bb boat sandbox list [--all]` / `sandbox new [--repo …]` / `sandbox info\|stop\|resume\|delete <id>` | Sandboxes |
| `bb boat sandbox wake <id>` | A chat or task stuck on "Machine is paused" or "resuming": bring its sandbox and chat back (sandbox, task or chat id; `--dry-run` first if unsure). See the boat-sandbox-wake skill |
| `bb boat sandbox resize <id> --type <size>` | Move a task's sandbox to another size without a follow-up (see Sandbox sizes) |
| `bb boat sandbox exec <id> -- <command>` | Run a shell command in a sandbox |
| `bb boat sandbox snapshot <id> <name>` / `sandbox snapshots` | Save a sandbox as a snapshot; list saved ones (`--snapshot <name>` on task start starts from one) |
| `bb boat project list [--local]` | Projects (and local bb projects as `local:<id>`) |
| `bb boat project add --name "Web app" --repo acme/web@main` | Add a project (repeat `--repo` for more repos; `--environment`, `--snapshot`, `--protocol`, `--workers`, `--delivery`, `--protected-branches "release, develop"`, `--instructions` or `--instructions-file`, `--size large` for its sandboxes, `--install always\|frozen\|off` for the dependency install before the checks Harbormaster runs itself: always, the default, installs before every run; frozen, faster, only when what it reads changed) |
| `bb boat project set <id> --delivery pr\|push` | Change a project: how work lands (draft pull requests, or ship after approval), and the same options as `add` (`none` clears protected branches, instructions or the size) |
| `bb boat project set <id> --check unit="pnpm test:unit" --check lint="pnpm lint"` | Propose the checks the plugin runs itself before a ship it checks (in order, in the project's first repo; `--check lint@acme/api="make lint"` for another of its repos; `--check none`: back to package.json's; `--withdraw-checks` withdraws one). In each repo they replace package.json's scripts; a repo with neither runs none (deleting package.json doesn't count, and a ship needs at least one checked repo). It prints the proposal's id: nothing changes until the owner's own words in the chief's chat name it ("Approve checks c_3f9a2b"). Never approve them yourself |
| `bb boat orchestrator new --project <id> --prompt "…"` | Start an orchestrator for a project (`--local` on this computer, `--cloud` in a new small boat sandbox, which needs bb Connect; without either, the cloud when bb Connect is set up; `--take-over <thread>` continues a previous one). It runs on the user's Agent for orchestrators with the Build preset's model at their Effort for orchestrators; `--provider codex`, `--model`, `--effort low\|medium\|high\|xhigh` only when the user asks |
| `bb boat orchestrator on` / `off` | Make the current chat an orchestrator, or stop (tools load on its next session) |
| `bb boat protocol show [--project <id>]` | The orchestrator protocol: shared rules, model presets, then the project's rules file |
| `bb boat relay status` | Each agent's usage, and which agent each orchestrator runs on |
| `bb boat config get [key]` | Every setting with its value (or one) |
| `bb boat config set <key> <value>` / `config reset <key>` | Change one setting, or put it back to its default |
| `bb boat config export [--output <file>]` | Back up every setting, the projects, model presets and the custom protocol as JSON |
| `bb boat config import <file> [--dry-run] [--replace-projects]` | Restore such a file (older versions' files too): applies it, then prints what changed (`--dry-run` only shows what would). A file with an invalid value is refused, dry run or not. Merges projects unless `--replace-projects` |

Add `--json` for machine-readable output. Every command has `--help`.

## Settings

`bb boat config get` lists every setting: bb's settings list (for example
`agents`, `workers`, `machineType`, `maxActiveSandboxes`,
`workerInstructions`) and the plugin's own (for example `relayEnabled`,
`extraProtectedBranches`, `evidenceUploader`,
`cloudOrchestratorFullAccess`). Change one with
`bb boat config set <key> <value>`, and only when the user asks.
`bb plugin config boat set` can't reach the plugin's own settings.

## Writing a brief

Agents run unattended and can't ask questions. A good brief has:

1. **Goal**: the outcome in one or two sentences.
2. **Context**: relevant files, modules, prior decisions, links to issues.
3. **Constraints**: what must not change, style or library rules.
4. **Acceptance criteria**: concrete checks, plus tests to add or run.
5. **Delivery**: `implement` tasks push a branch and open a draft pull
   request on their own (or only commit, in projects that ship after
   approval); say if the pull request should target a different base
   branch.

The plugin adds the repository location, git setup, the user's and the
project's instructions, and a required `=== REPORT ===` block at the end of
the agent's answer.

## Screenshots and recordings

When the user turned uploads on ("Screenshots and recordings",
`evidenceUploader`: `builtin`, or their own `owner/repo:path@ref` script),
every task sandbox has `evidence-upload`. Agents run
`evidence-upload <files or folders> --name <short label>` and paste the
printed links into their report; `evidence-upload --link <key>` prints a
fresh link. The built-in uploader reads its bucket and keys from the boat
environment (`EVIDENCE_BUCKET`, `EVIDENCE_ACCESS_KEY_ID`,
`EVIDENCE_SECRET_ACCESS_KEY`, and `EVIDENCE_ENDPOINT` or
`CLOUDFLARE_ACCOUNT_ID`). Never ask for or print key values.

## Rules

- Use task ids from command output. Never guess them.
- Refer to a chat as a bare `@thread:thr_…` (or `@thread:thr_…#msg=N`), as
  command output does. Never put one inside a Markdown link target like
  `[chat](@thread:thr_…)`: bb opens that as a missing file. Markdown links
  are for URLs and files only.
- Prefer one task per independent change; don't run two `implement` tasks
  on the same branch.
- Never point a task at a protected branch: `main`, `master`, the task's
  base branch, any project's base branch or protected branches for that
  repo, or one in the user's "Extra protected branches"
  (`extraProtectedBranches`). Tasks push their own branch and open a draft
  pull request. The plugin refuses such tasks.
- In projects that ship after approval, work reaches the base branch only
  through `bb boat task ship` after the user's OK in the orchestrator chat
  (or their explicit approval in the in-thread shipping form). Opening the
  form or writing a note is not approval. Never discard unshipped work unless the user says
  so.
- Frontier at `--effort max` is refused unless the user approved it
  (`--user-approved`).
- Close tasks when their work is merged or abandoned, so sandboxes are
  freed.
- Don't delete sandboxes that open tasks use (`sandbox delete` refuses).
- If a start fails with `boat_at_capacity`, close or stop something, reuse a
  sandbox with `--sandbox <id>`, or tell the user that a bigger boat plan
  (`boat billing plan`) or a higher "Sandboxes at once" raises the limit.
- `bb boat config import` and `bb boat config set` change the user's
  settings: run them only when the user asks, and show them the
  `--dry-run` summary of an import first.

## Automatic paid Claude fallback

The owner can opt into `paidClaudeFallback` in Usage limits or with
`bb boat config set paidClaudeFallback true`. Use included allowances first;
only then may eligible bb task chats and orchestrators use Claude extra usage
when Account Pooler reports recent availability. Claude enforces billing; Harbormaster
cannot read a money cap or balance and never buys credits. Headless Harbormaster tasks
need per-request paid approval unless `paidClaudeHeadless` is also enabled
after the owner confirms the same Claude subscription and billing account. Do not name a provider/model to bypass a
waiting receipt or dispatch replacement work. If billing is unavailable, keep
waiting. This setting changes spending behavior: set it only when the owner asks.
