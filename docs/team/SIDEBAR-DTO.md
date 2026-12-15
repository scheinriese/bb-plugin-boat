# sidebarState.team v1

`sidebarState({version: 1})` remains backward compatible. Team off omits
`team`. Team on adds the following DTO; its runtime schema is exported as
`teamSidebarSchema` in `contract-team.ts` and included in the existing sidebar
RPC output. The top-level sidebar revision includes this entire block.

```ts
type TeamSidebar = {
  version: 1;
  enabled: true;
  yourMove: { count: number; overdue: number; confirm: number };
  projects: Array<{ // max 200
    bbProjectId: string; // native bb project of leadThreadId
    orchestratorProjectId: string | null; // Harbormaster project id
    icon: string; // bb glyph name, currently Folder
    leadThreadId: string;
  }>;
  lead: TeamMember | null; // null only before a real home exists
  members: TeamMember[]; // max 200; specialists and project leads; excludes chief
  hideFromSections: string[]; // max 201; chief/specialist home thread IDs
  revision: string;
  truncated: boolean;
};
type TeamMember = {
  memberId: string;
  threadId: string; // an existing home, never a synthetic assignment ID
  bbProjectId: string; // native bb project of threadId
  orchestratorProjectId: string | null; // Harbormaster project id for a lead
  name: string;
  kind: "lead" | "specialist" | "project-lead";
  avatar: { initials: string; color: string };
  status: "active" | "paused" | "archived";
  preview: {
    kind: "needs-you" | "activity" | "counts" | "last-message";
    text: string;
    tone: "neutral" | "attention" | "danger" | "success";
  };
  unread: { messages: number; cards: number };
  order: number;
  backgroundThreadIds: string[]; // max 100 per member
};
```

`yourMove.count` is the number of rows in Today's Your move (SPEC §5.9, "Your
move: one list"), the same list `teamState.yourMove` returns: open, confirming
and verifying asks (including adopted Harbormaster decisions and PR review
asks), open decisions no ask adopted, overview work ready to ship or merge
across every project, tasks that need the user or stopped on an expired
sign-in or refused access, and the missing sign-ins from the last setup
reading. `overdue`
counts the listed asks past due; `confirm` counts the listed Confirm asks plus
the Ship and Merge rows. It belongs only on the chief tile.
When Workbench is the selected thread-list provider, the native navigation
badge is suppressed. No custom thread list is registered by Harbormaster.

The chief preview is **her latest line**, saved from `thread.idle`, with a
neutral “Ready to help” fallback. **Next** belongs in the tray, never on the
tile. Non-chief rows use current work or ask text. The avatar DTO intentionally
stays small: H3/H2 face selection and motion belong to the sidebar renderer;
source assets are in `docs/team/design/avatars/`.

`unread.messages` is zero until native read-state integration is implemented;
`unread.cards` counts the member's open asks, not unread messages. A task's
ask marker belongs on the blocked task row, with a neutral member preview
when the task is under a project. Do not draw a second marker from cards alone.


The nested block has its own required `version: 1`. Runtime schemas cap
`members` and `projects` at 200 each, `hideFromSections` at 201, and each
`backgroundThreadIds` at 100. All ids are nonempty and at most 200 characters;
names are at most 40, preview text 160, avatar initials 8, avatar colour 32,
project glyph 64 and revision 64. Oversized arrays are sliced and
`truncated: true` reports omitted rows or background threads. The chief is
retained independently of the member cap. `yourMove` always counts **all**
Your move rows, including asks whose member row was omitted.

Reading `sidebarState` only reads: the bounded Team projection, Harbormaster's
open tasks and decisions, and the setup reading bb last showed. It never
mirrors native tasks, opens a confirmation or performs setup. The Your move
reading behind `yourMove` is reused until the plugin announces a change, the
store changes, a new setup reading arrives or 15 s pass, so a poll with
nothing changed reads no task statuses again. Workbench detection reads the selected
`sidebar.threadListProvider`, which bb stores as `<pluginId>/<registrationId>`.
Workbench's plugin id is `workbench-sidebar` (`workbench-sidebar/thread-list`);
the earlier bare `workbench` and colon forms are still accepted. With bb's
default, `__automatic__`, bb draws the first installed thread list plugin, so an
installed and enabled Workbench counts as selected (read from the plugin list).
An explicit other choice, such as bb's own `thread-list/thread-list`, keeps the
native count; so does a plugin list that can't be read. Unrelated preference
text never matches.

Project mapping uses the native bb thread as its authority. `projects[].bbProjectId`
is read from `threads.get({ threadId: leadThreadId })`; it is never a
Harbormaster project slug. The additional `orchestratorProjectId` preserves the
Harbormaster project id separately. Each member row also carries `bbProjectId`
and `orchestratorProjectId` (null for the chief and specialists). The chief's
native project is `proj_personal` for a generated Personal home; an adopted home
uses its actual native bb project, refreshed from the fixed home thread on sync.
Lookup failures retain the last verified mapping while delivery waits.

Only the newest registered, unarchived, undeleted orchestrator per Harbormaster
project appears as a project lead, matching Projects' current-orchestrator
selection. Unscoped operator chats are excluded. Old Team lead records are
archived in place; native chats and native registrations are unchanged. Active
work and ask member references move to the current lead; existing scoped grants
are never transferred.

Only work becoming ready after the first successful Team enable gets a Review
ask. All legacy open decisions still count. Existing installs recover the
cutoff from the chief's earliest home-moved event (or chief creation if that
event is unavailable); off/on and reloads preserve it. Historical ready work
that you can ship or merge from the overview is in Your move as a Ship or Merge
row (no ask) and counts. The rest stays in Today’s collapsed **From before
Team** group, outside the sidebar counts. `teamState` exposes `enabledAt: string | null` and
`beforeTeam: { taskId: string; title: string; threadId: string | null; readyAt: string }[]`.
The active task projection includes open work and activity updated in the last
24 hours; older native projection records remain stored for audit but are hidden
from Board, member previews and injected open work. Resumed or recently updated
native work can rejoin the projection.
