# Ask Nora

With Team enabled, **Ask Nora** in the Team page header opens the same quick
ask as **Team: Ask Nora** in bb's command palette. Its default binding is
Command+Shift+J on macOS and Control+Shift+J elsewhere. Rebind the command in
bb's keyboard settings; Command/Control+J remains bb's panel toggle.

Enter sends the text to the chief's current home chat, queuing it when a turn
is active. Escape or a click outside closes the dialog and returns focus.
Failed sends keep the draft and show the error. There is no automatic retry.
Waiting asks use the tray's urgency order, with search at 20 asks. Confirm
asks open the existing confirmation view without approving an action.

The command explains when Team is off. The server also checks Team and the
home chat before sending. If an older host lacks app overlays, the page entry
mounts its own dialog. If commands are unavailable, the page entry still works.
SDK 0.6.104 supports both APIs. Newer hosts exposing
`experimental_useCommandShortcut` show the current binding, including rebinds
and an unbound command. Older hosts show a tooltip-labelled default hint.
The minimum SDK remains 0.6.104.

For the isolated, interactive example-day preview, build first and run:

```sh
HOST=0.0.0.0 PORT=4174 node scripts/team-preview-server.mjs
```

Open `/?scene=ask-nora&theme=dark` or `/?scene=ask-nora&theme=light`.
This preview sends only to a fixture stub and never connects to bb or a cloud
provider. It implements a preview-only keyboard listener; production uses
bb's rebindable command registry.

Design: [HANDOFF §3.10](design/HANDOFF.md#310-ask-nora-overlay-j).
The panel uses the exported 560 px width, 48 px composer, 32 px rows and 12 px
radius. It is centered, with 16 px gutters on narrow viewports. No movement is
introduced, including with reduced motion. The exported overlay reference is
in `design/frames/handoff-components.png`; no separate light or phone overlay
frame is supplied.
