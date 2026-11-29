# Harbormaster 0.3.0 release candidate

Status: a local release candidate for review. It hasn't been pushed, tagged,
published or installed anywhere. The changelog entry is in
[CHANGELOG.md](../CHANGELOG.md#030-release-candidate-not-tagged).

## Sources

| Source | Commit | Review |
| --- | --- | --- |
| `main` | `1c1dc88` | Merged pull requests up to #44 |
| Sandboxes usage and machine states (#45) | `e493f56` (5 commits on `1c1dc88`) | Approved in an independent re-review |
| Team phase 1a (#47) | `a041f60` (7 commits on `team`) | Approved in an independent re-review |
| Team spec and design branch `team` | `659f604` (19 commits on `1c1dc88`, docs and design assets only) | Spec reviews on #46 cover it through `eaa24f3`; see below |

The two branches touch no file in common, and both merged without conflicts.

**Ancestry without a recorded review of its own.** Two commits on `team`, after
the last spec review (`eaa24f3`):

- `e266adf`: SPEC §10.5 (sidebar provider marks and nesting) and the Board
  detail row's Confirm wording. Docs only.
- `659f604`: the design handoff (`docs/team/design/HANDOFF.md`,
  `MOTION-SPEC.md`, the motion prototype, 26 frames and 256 avatar SVGs).
  Docs and assets only.

The Team implementation review (#47, base `team`) treated both as its
specification, but neither was reviewed as a change of its own. No plugin
code comes from them.

**Commits added in this candidate**, after the two merges:

1. Hide the native Team count whenever Workbench draws the thread list.
2. Show Team asks once above the composer, with the designed tray and strip.
3. Preview and check the tray and strip in a chat column.
4. Lay out Today's Answered today rows as the shared receipt.
5. Typecheck against SDK 0.6.157, the SDK bb 0.50.1 bundles, and add it to CI.
6. Version 0.3.0, the changelog, this document and the install notes.
7. SECURITY.md: what Team stores and how answers are attributed.

## What the candidate fixes

- **The ask tray was mounted twice.** `app.tsx` registered the same ask list
  as a thread context segment and as a thread context card section. Context
  segments keep showing in card mode, so on a wide pane the chief's chat
  showed the whole list above the composer and again in the right-hand context
  card. The asks are now one bare composer banner with one role per chat: the
  tray in the chief's home and the strip in a chat an ask blocks. Nothing
  appears in the context card. A test bundles the real `app.tsx` against a
  recording host and fails with the old registrations.
- **The tray didn't follow the handoff.** It was headed "Nora's ask tray",
  nested a bordered card in a bordered card, listed every ask, gave every
  asker without a matching avatar Nora's face, and showed the engine's
  placeholder "unblocks Continuing the project work". It now follows
  HANDOFF §3.4–3.9 and §6: one 720 px surface, "Waiting on you · most urgent
  first · Fold", the first three asks in tray order and Show all for Today,
  the asker's own face (or their initials), full titles, receipts that leave
  the other rows answerable, the Next line's real count and the held-send
  countdown. The answer, confirm, revision and provenance flow is the
  reviewed one, now shared by every surface.
- **Two needs-you counts with Workbench.** bb stores the thread list choice as
  `<pluginId>/<registrationId>` and defaults to `__automatic__`. Workbench's
  plugin id is `workbench-sidebar`, so the old check matched neither. The
  Harbormaster nav entry then showed the count next to the chief's tile.
- **Today's Answered today** rows now use the shared receipt layout.
- **SDK 0.6.157 typecheck.** `summaryOnly` left `ThreadTimelineArgs` in
  0.6.157. The goal handover read and the task transcript still send it, so
  hosts on 0.6.104 get full rows, but untyped.

## Validation in this sandbox

All of these run offline with fakes, against fictional data:

- `npm run typecheck`, with SDK 0.6.104 (the pin), 0.6.132 and 0.6.157.
- `npm test`, the full suite, with SDK 0.6.104 and again with 0.6.157.
- `node --test test/team-asks.test.ts test/team-review.test.ts`: the
  registration, tray, strip and Workbench detection checks.
- Causal checks: putting the old segment and card section back makes the
  registration test fail. Putting the old Workbench check back makes both
  detection tests fail.
- `bb plugin build .` and `bb plugin build ./harbor` with bb 0.50.1 (SDK
  0.6.157). A production-dependencies-only build, as CI does for a Git
  install, with bb 0.48.1, 0.49.0 and 0.50.1.
- `scripts/team-asks-capture.mjs`, run against the fixture preview, checks the
  tray and strip geometry in Chrome: one tray, 720 px, radius 10, a 36 px
  header, 12 × 14 rows, 13/18 titles, 26 and 28 px buttons, a 36 px strip with
  22 px buttons, no Team content in the context card, no horizontal overflow
  at 390 px, and the composer still visible.
- gitleaks over the history, the diff and the built bundles, the personal
  string scan, the public commit identity check and `git diff --check`.

**Not verified here:**

- At candidate preparation, SDK 0.6.205 didn't typecheck. This is resolved
  by the Unreleased compatibility fixes: context card `title`, dispatch
  `sendAt`, a newly required thread-list `limit`, and thread-action
  `experimental_threads`. The existing `hostId` and `includeHidden` filters
  remain supported. See [SDK compatibility](sdk-compatibility.md) for validation.
- The SDK's fake host accepts the previous version's migration list against a
  database this version migrated. A real bb host's storage wasn't exercised.

## Runtime baseline

The owner's installed runtime was checked read-only by the orchestrator, not
by this task. Harbormaster and its `harbor` companion are 0.2.8, and Workbench
is 0.1.3. All run from local path installs, and bb bundles SDK 0.6.157 and
marks them compatible. **A Git tag or a merge to `main` doesn't update a
local path install.** The operator rebuilds from a checkout and reinstalls the
paths as below. Nothing in this task touched that runtime.

The engines are unchanged: bb 0.48.1 or newer, Plugin SDK `>=0.6.104 <0.7`.

## Install (operator)

Before updating, note the commit you have installed now
(`git -C <installed checkout> rev-parse HEAD`) and export a private settings
backup:

```sh
bb boat config export --output boat-settings-backup.json   # keep it private
```

Then, in a checkout of the candidate:

```sh
npm ci --ignore-scripts
npm rebuild better-sqlite3
npm run typecheck
npm test
npm run build                      # builds Harbormaster and the harbor companion
bb plugin install "$PWD"
bb plugin install "$PWD/harbor"
bb plugin list                     # both at 0.3.0
```

If `bb plugin build` stops with `Cannot find module 'npm/package.json'`, run
the build with `NODE_PATH="$(npm root -g)" npm run build`. A Git install
updates with `bb plugin update boat` once the release is on `main`. Update
the companion the same way.

Team stays off until **Settings › Harbormaster › Team › Enable Team**.

## Roll back

1. **Team only:** turn **Enable Team** off. Team's tools, ask surfaces,
   sidebar block and delivery stop. Orchestration and the Cloud agents page
   continue. The records and the chief's chat are kept for a later re-enable.
2. **Code:** check out the commit you noted, then build and reinstall both
   paths:

   ```sh
   git checkout <previous commit>
   npm ci --ignore-scripts
   npm rebuild better-sqlite3
   npm run build
   bb plugin install "$PWD"
   bb plugin install "$PWD/harbor"
   ```

   Don't remove the plugin, since that deletes its settings. Don't delete
   the database or edit its migrations either. The previous version ignores
   the new tables.
3. **Settings:** only if they need restoring, preview the backup with
   `bb boat config import boat-settings-backup.json --dry-run`, then import
   it.

## Workbench companion

Harbormaster 0.3.0 doesn't need Workbench. Without it, Team falls back to a
pinned chief chat and the Harbormaster nav entry carries the count.

With Workbench, Workbench draws the chief's tile and member rows from
`sidebarState.team` ([SIDEBAR-DTO.md](team/SIDEBAR-DTO.md)). The
Workbench changes for Team are in review in their own repository. Its last
public head (`f25971a`) has two known blockers: drag and drop at the
production root has to find the right context and member tree, and pinned
member work without a project must appear exactly once. Fixes are in
progress elsewhere. **This candidate claims no cross-plugin approval**, and
fixtures from older Workbench states don't count as one.

Contract for the count, as Harbormaster now implements it:

- Harbormaster hides its nav count whenever Workbench draws the thread list:
  an explicit `workbench-sidebar/…` choice, or bb's `__automatic__` default
  with Workbench installed and enabled.
- Workbench shows `team.yourMove.count` on the chief's tile and nowhere else.
- If the plugin list can't be read, Harbormaster keeps its count, so the
  count is never lost.

## Live checks still pending

- **Steer recovery.** It needs a real Bad Request failure right after a
  steer. The expected result is one resend, plus one `/goal` resume where
  the failure blocked a Codex goal. The offline contract tests pass, but
  they don't prove the live path. No paid or live provider failure was
  manufactured for this candidate.
- **The tray and strip in bb's composer banner slot.** They were checked in
  the fixture preview, not in a live bb. How bb spaces and orders the
  composer banners against its own cards hasn't been observed.
- **Enabling Team on a live bb** with the combined candidate: the home chat in
  Personal, pinned without Workbench.
- Paid sandbox runs and provider allocations, which use offline fakes.

## Team: designed, not built yet

The Team design (SPEC.md, EXAMPLE-DAY.md, HANDOFF.md, MOTION-SPEC.md and the
final frames) describes more than phase 1a. Phase 1a is not the final
product, and these are known gaps rather than accepted scope. The list isn't
a complete fidelity audit.

- Home chat rollover with the handoff note and Earlier conversations (§6.8).
- About me, member memory, the journal and topic notes (§6).
- Standing instructions import and export, team-rules proposal cards, and
  the home history Undo.
- Routines, follow-ups, check-ins and health checks (§7), automated machine
  monitoring and a dedicated Problems chat.
- Specialist templates, new members, per-member connections and secrets (§5.8,
  §9), and per-source trust levels.
- Ask Nora (⌘⇧J, HANDOFF §3.10) and the compact phone Team page.
- Undo windows ("Undo until 11:25") for reversible answers. The engine
  never sets `undoUntil`.
- A held send's Cancel. The tray shows "Sending in 18 s", but there's no
  Cancel that only stops the send; "Wasn't me? Pause and revoke" also pauses
  the member.
- The stalled · nudged status and its slate badge (§4.10, §6.8).
- The Do ask's verifying receipt ("Key saved 17:05 · checking") and the
  confirm view's timed-out and changed state rows as drawn.
- The Calm faces (H2) appearance setting. Initials stand in for members
  without a designed face.
- A specific "unblocks" for adopted Harbormaster decisions, where the tray
  shows only the asker.
- Native read state for `unread.messages`.
- Workbench's side: the chief's tile with orbit and dock motion, member rows,
  provider marks (§10.5) and the Next line on the tile.
