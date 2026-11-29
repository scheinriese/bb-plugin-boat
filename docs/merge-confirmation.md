# Pull request merge confirmation

The `requestMerge` RPC opens the confirmation in the task chat and returns immediately. Only its explicit matching Merge choice authorizes the operation; notes, cancellation and older requests never authorize a merge.

Before showing the form, Harbormaster reads the PR from GitHub with the bb server's existing `gh` login. Reads are bounded and uncached: additions/deletions, commit count, HEAD/base, reviews, enabled merge methods, and up to 100 checks. Unknown, pending, failed or truncated checks, draft PRs and blocking branch rules prevent merging. Repository and PR URL must agree with the task.

Approval applies to the exact task generation and GitHub snapshot. Harbormaster takes the existing sandbox lifecycle claim, rechecks both, then invokes `gh pr merge --match-head-commit <approved HEAD>` with an enabled merge method. It never bypasses rules or deletes the branch. A PR queued by GitHub remains queued until a read confirms it actually merged. A confirmed merge records `merged`, marks an unchanged idle task done, and keeps its sandbox. Concurrent new work remains open.

The UI uses bb's native pending-interaction frame. The SDK controls its header, requester attribution and scroll limits. Keyboard hints use the current bb bindings.

Shipping uses the existing guarded service path. Before requesting approval it reads diff counts and checks rebase feasibility in a disposable clone with hooks disabled. It does not fetch, checkout or rebase the task checkout. Test counts are shown only when supplied by verified execution evidence; agent prose does not constitute independently run tests.

Team's Merge… action uses this same request and renderer in the task chat.
Choosing the Team option only records the handoff, including its surface and
provenance. Team tokens cannot authorize a merge. The shared approval also
checks the ask's revision; cancellation or changed work requires a new request.
Team handoffs name the exact ask and revision. Pending requests only deduplicate
for the same approval context. A native request opened before Team was enabled,
a different ask or a different revision cannot adopt the old confirmation:
the incompatible request invalidates it. Cancel the pending form and request a
fresh confirmation; submitting the invalidated form never authorizes a merge.
The ask records approval only after the shared confirmation passes its checks,
and records a merged receipt only after GitHub confirms the outcome. A queued
or unverified merge keeps the task open and raises an outcome-check incident.

For an isolated interactive example-day preview, build the plugin, then run
`HOST=0.0.0.0 PORT=4186 node scripts/team-preview-server.mjs` and open
`/?scene=merge-flow` (add `&theme=light` for light). The preview renders the
production components with fictional fixtures and simulates the outcome locally;
it never contacts bb, GitHub or a provider.
