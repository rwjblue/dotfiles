# Storage and recovery

Projects has no hosted service, account, or synchronization. Its database is
local to one machine, and Pi stores transcripts separately. The optional
browser dashboard only serves the board on that machine.

| System | Default registry |
| --- | --- |
| macOS and Linux | `${XDG_STATE_HOME:-$HOME/.local/state}/pi-projects/board.sqlite` |
| Windows | `%LOCALAPPDATA%\pi-projects\board.sqlite` |

Set `PI_PROJECTS_DIR` to an **absolute, private local directory** to use a
separate board. Start every Pi process and dashboard for that board with the
same value. The registry stores tasks, library entries, chat links, Rex
home IDs, pending briefs, approved responses, reports, and handoffs. It is not a transcript
backup. Don't share a live SQLite file across hosts or use a synced folder. On a new machine,
resume or import the Pi chats and recreate their project links.

## Read the board from a terminal

From the package directory:

```sh
node board.mjs --watch --project=release
node board.mjs --json
```

For a live, interactive browser view, see [the dashboard guide](dashboard.md).

## If a session closes or fails

- **Coordinator closed:** If the Rex session is still running, its workers
  can keep going. From an interactive shell, run
  `pi '/project coordinator release'` (replace `release` with your slug), or
  use `/project coordinator release` in Pi. No tracked launcher is required.
  Use the same board (`PI_PROJECTS_DIR`, if set) as before. In Rex this restores
  the named session if needed; outside Rex it switches to the saved chat.
  If the coordinator is already open, use its existing terminal.
- **Project archived:** `/project close` leaves the project’s records, Rex home
  reference, and transcripts intact. It doesn’t kill unrelated Rex panes.
  Use `/projects --archived` to browse or `/project reopen <slug>` to resume.
- **No saved transcript:** Resume does not make a replacement chat.
  Restore the original transcript from backup before retrying. Pi normally
  doesn't save a chat until it has a conversation; `/project new <slug>`
  saves an empty coordinator immediately.
- **Worker interrupted:** Reopen its transcript from the board or Pi's
  session picker. Check what happened before retrying. Projects never
  replays a tool call or retries an uncertain launch.
- **Chat missing:** Confirm it wasn't started with `--no-session` and that it
  loaded Projects. For an already-open chat, run `/reload` after installation.
- **Notifications unavailable after an upgrade:** If `/project notifications`
  says Pi kept an older Projects registry, fully quit Pi and resume the same
  chat (for example, with `pi --resume`). Running `/reload` again won't replace
  the cached registry. This is only needed for Pi processes that still have
  the older registry loaded; your saved chat and project records stay in place.
- **Board is empty after moving from the prototype:** If you set
  `XDG_STATE_HOME`, point `PI_PROJECTS_DIR` at the previous directory
  (`$HOME/.local/state/pi-projects`) to keep using it.

## Verify recovery and worker handback

Use a test project with an existing task and a saved coordinator. Quit the
coordinator without archiving it, run `pi '/project coordinator release'`,
and confirm that `/projects release` shows the same project and task (press
**2** for Tasks). Try again from another terminal while the coordinator is
open: in Rex it focuses the same tab; outside Rex it tells you to return to
that terminal. Neither should make a second coordinator.

In Rex, ask the coordinator to dispatch a worker on that task and end its
turn. Once the worker hands back its result and quits, check `/projects release`
for the report and its task link. Expect a completion notice only if
`/project notifications on` is enabled and the review finds the handback
noteworthy; the board keeps the result either way. A handback does not start
a coordinator turn. Verify that **Enter** opens the saved worker for direct
conversation, or approve a same-task follow-up to run it unattended again.

For a disposable Linux/macOS integration check from the package directory,
run `node test/worker-lifecycle-smoke.mjs /path/to/pi/dist/bundle/cli.js /path/to/rex`
in a source checkout. This starts its own Rex server on a private socket,
uses a local scripted model with no real credentials, and removes its scratch
registry and transcripts afterward.

## Uninstall

Run `pi remove "/absolute/path/to/packages/pi/projects"` and reload or restart
Pi. This leaves the local registry and Pi transcripts in place.
