# Usage refresh audit

The incident was traced against main `d2f03ce`, with paid Claude fallback on,
three enabled Claude subscription accounts and both agents available. These
are code-derived estimates of RPC requests, not measurements of the owner's
Anthropic traffic. Each quota refresh visits every routed account, even when
only one agent is starting work.

## Harbormaster before this change

There is one `provider-usage.v1.getResource` call site, in `src/quota.ts`.
The paths requesting `fresh: true` are:

| Path | Forced requests per account |
| --- | --- |
| `src/runtime.ts` relay pass, scheduled each minute by `server.ts` | About 60/hour with paid fallback on; 0 forced with it off |
| `src/service.ts` subscription admission | One per assertion: public starts can assert three times (two queue guards and the paid fallback check); a normal follow-up asserts once |
| `src/start-queue.ts` waiting queue | One shared preflight every 30 seconds while requests exist: up to 120/hour, even when all agents are full |
| Queue dispatch after preflight | Up to three additional reads per candidate: dispatch, service admission and final insertion; at most three candidates per tick |
| `src/native-start.ts` native admission | One per admission attempt |
| `src/service.ts` scoped Claude continuation, recovery, conversion, failover | One per admission assertion; some operations can check both scoped permission and subscription room |
| `src/rpc-usage.ts` explicit Refresh | One `account.refreshUsage` per enabled Pooler account per press, then reads Pooler resources with `refresh: false`; host login sources get `refresh: true` |
| Overview, relay status, usage view, paid-resume pass | No forced refresh directly; use `read()` and the one-minute quota cache, plus Pooler `status.get` |

For example, one persistently blocked queue, four successful public starts and
two follow-ups in an hour, with an overview open, could request **194 forced
checks/hour/account**: 120 + 60 + (4 × 3) + 2. That is **582 across three Claude
accounts**. Without queued work the same example is 74/account/hour (222 total).
This excludes explicit refresh presses, native attempts and recoveries.
An open overview does not itself add forced checks; the relay invalidates its
cached display each minute. Concurrent readers were not deduplicated.
Queue dispatch failures after final admission could raise the queue contribution
as high as 1,200/hour/account (120 preflights plus 120 × 3 candidates × 3 reads).
This is an upper bound, not a normal blocked queue's rate.

## Shared budget after this change

`src/usage-refresh.ts` shares state per plugin API, source and resource/account ID,
including separate quota readers and the explicit Refresh button. All forced
checks use the same three-minute window, with one in-flight request per account.
A button press shares the current result or pending check; it cannot bypass
throttling or backoff. Successful readings permit at most **20 forced
checks/hour/account** under continuous demand (60 total for three accounts).

A rate-limit response delays the next forced check by **5, 10, 20, then 30
minutes**, capped at 30. Continuous rate limiting produces attempts at minutes
0, 5, 15, 35, 65, etc.: four in the first hour, then about two/hour/account.
A successful fresh result resets the backoff. Cached subscription readings are
trusted for at most 30 minutes from the resource's top-level `observedAt`;
provider hit-limit flags still override them. No raw account identifiers or
provider messages are included in quota diagnostics.

## Account Pooler evidence for bb

Inspected the bundled Account Pooler in **bb-app 0.50.1**, at the package-relative
path `server/dist/builtin-plugins/account-pool/dist/server.js`. This is the build
package available in this task, not proof of the owner's deployed bb version.
The relevant named methods and values in that bundle are:

- `AccountPoolHub.start()` loops over `refreshUsage()` and then waits `W0`,
  defined as 300 seconds: up to **12 scheduled attempts/hour/account**. Active
  accounts with in-flight model requests are skipped.
- `refreshAccountUsage()` shares `usageRefreshes` promises and records
  `lastUsageRefreshAt`. Normal reads skip when less than `W0` has elapsed.
  Forced reads pass a minimum age of zero, bypassing that age check.
- The usage resource handler calls `refreshUsage(resourceId, refresh)` even
  for `refresh: false`. **A cache-permitted read may therefore contact the
  provider after five minutes** in this version. Harbormaster controls forced
  RPCs; it cannot impose a global upstream HTTP ceiling through this API.
- The Claude adapter issues the usage HTTP request, parses successful responses
  and cancels non-successful response bodies. This bundle does not expose a
  growing usage-429 backoff there. Its OAuth token-refresh backoff is a separate
  mechanism. The incident's specific rate-limit wording was not present in this
  version, so newer deployed behavior may differ.
- The usage contract returns `observedAt` beside `usage`, not inside it.

The inspected Pooler's regular 12/hour polling is smaller than Harbormaster's
previous 60/hour relay alone or 180/hour relay-plus-queue. These are not always
additive: forced checks update the Pooler's last-attempt time and can suppress
its next scheduled check. Other apps, other bb instances and newer Pooler
versions remain outside this audit. No bb code or settings were changed.
