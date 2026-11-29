# SDK 0.6.205 compatibility

The dependency pin stays at 0.6.104, and both plugins retain
`bbPluginSdk: >=0.6.104 <0.7`. The regular CI matrix now also pins 0.6.205;
the weekly job continues to test the latest SDK and bb.

## Reproduced failures and fixes

Typechecking the unchanged candidate with 0.6.205 reproduces four API
incompatibilities (11 diagnostics including repeated call sites and tests):

| API change | Fix |
| --- | --- |
| Context card registrations no longer declare `title` (TS2353, two registrations). | A structural registration helper retains the heading older hosts require, while checking every other field against the installed SDK. |
| Dispatch wait decisions declare `recheckAt` instead of `sendAt` (TS2353, plus TS2339 in tests). | A local decision union retains `sendAt`. Older hosts need it; newer hosts accept it as the legacy name and reject decisions containing both names. The existing wait test checks that only the legacy field is sent. |
| `threads.list` requires `limit` (TS2345). | A localized argument assertion preserves the keeper's unbounded listing, including hidden chats. Both old and new runtime routes accept an omitted limit. Adding an arbitrary limit could miss a working chat and suspend its machine. |
| Thread-action data now requires `experimental_threads` (TS2345, two callers). | The shared role hook accepts `Pick<PluginThreadActionDataInput, "threadIds">`, which is all it reads and all its composer/command callers need. |

The earlier release note incorrectly attributed the thread-list failure to
`hostId` and `includeHidden`; both filters remain supported. No Team tray
files were changed.

## Reproduction

Swap SDKs the same way CI does, without changing the manifest or lockfile:

```sh
npm install --no-save --package-lock=false --ignore-scripts --no-audit --no-fund @get-bb/plugin-sdk@0.6.205
npm run typecheck
npm test
```

Repeat typecheck with 0.6.104, 0.6.132 and 0.6.157. The root TypeScript
configuration includes both Harbormaster and harbor. Run the two plugin
builds sequentially with `npm run build`.

## Validation results

Local validation used Node 24.22.1:

| SDK | Typecheck (both plugins) | Full test suite |
| --- | --- | --- |
| 0.6.104 | Pass | 2,090 passed, 2 skipped, 0 failed |
| 0.6.132 | Pass | Not rerun |
| 0.6.157 | Pass | Not rerun |
| 0.6.205 | Pass | 2,091 passed, 1 skipped, 0 failed |

The optional Bash 3 check was skipped because Bash 3 was unavailable. The
0.6.104 suite also skipped gitleaks before it was installed; the required
gitleaks rule test subsequently passed separately, and ran in the 0.6.205
suite.

Both plugins built successfully with bb 0.48.1 (SDK 0.6.104) and
bb 0.50.2-nightly.46177067194.1 (SDK 0.6.205). The sandbox's system bb
initially failed to locate `npm/package.json`; standalone builders with
`NODE_PATH` set to `npm root -g` completed successfully. No plugin was
installed or reloaded.

Gitleaks 8.30.1 found no leaks in Git history, the diff, or either built
plugin. Its required rule tests passed. The changed files passed the
personal-string scan for private email addresses, home paths and personal
Connect hosts. The public commit identity check and `git diff --check`
also passed. The manifest, lockfile and SDK pin remain unchanged.
