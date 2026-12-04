# Storage and recovery

Projects has no hosted service or synchronization. Pi stores native transcripts
separately; the Durable host keeps each worker’s SQLite history next to the
board. The browser dashboard only serves the board from the local host.

| System | Default registry |
| --- | --- |
| macOS and Linux | `${XDG_STATE_HOME:-$HOME/.local/state}/pi-projects-durable/durable-board.sqlite` |
| Windows (native chats only) | `%LOCALAPPDATA%\pi-projects-durable\durable-board.sqlite` |

Set `PI_PROJECTS_DIR` to an **absolute, private local directory** to use a
separate board. Use the same directory for every Pi process, dashboard and
worker host for that board. The registry stores tasks, library entries, chat
links, Rex home IDs, approved intents, receipts, reports and handoffs. Do not
share live SQLite files across hosts or use a synced folder.

Projects refuses registries in a legacy or unrelated SQLite format rather
than converting them. Leave a rejected file intact and use a supported
Durable registry or a separate empty directory.

## Back up and restore

Stop the worker host, dashboard, and Pi processes using the board before
copying it. Back up `durable-board.sqlite`, the per-worker `<worker-id>.sqlite`
files, and any accompanying SQLite sidecars together. Back up the linked
native Pi transcripts separately; the board stores paths, not transcript
contents. Keep these copies private.

To restore, keep those processes stopped and restore the matching database
files into an empty private local directory. Restore native transcripts to
their saved paths, then start the host, dashboard, and Pi with
`PI_PROJECTS_DIR` set to the restored directory. Inspect interrupted workers
before recovering them; restoring a backup does not undo external effects.

## Read the board from a terminal

From the package directory:

```sh
node board.mjs --watch --project=release
node board.mjs --json
```

For a live browser view, see [the dashboard guide](dashboard.md).

## If a session closes or fails

- **Coordinator closed:** Durable workers can continue as long as their host
  runs. From an interactive shell, run `pi '/project coordinator release'`,
  or use `/project coordinator release` in Pi. Use the same board as before.
  In Rex this restores the named session if needed; outside Rex it switches to
  the saved chat. If it is already open, go to the existing terminal.
- **Project archived:** `/project close` leaves the records, Rex home reference
  and histories intact. Use `/projects --archived` to browse or `/project reopen
  <slug>` to reactivate the project.
- **Native transcript missing:** Restore it from backup. Native resume does
  not make a replacement chat. `/project new <slug>` saves an empty coordinator
  immediately even though Pi normally waits until its first conversation.
- **Worker interrupted:** Restart the host, then open the worker and inspect
  before explicitly recovering. An uncertain effect is never automatically
  repeated. See [worker recovery](../durable/README.md).
- **Chat missing:** Confirm that it was not started with `--no-session` and
  that the new Pi process loaded Projects with the intended registry.

## Verify recovery and worker handback

In a test project, dispatch a worker and close the coordinator without
archiving. Confirm its handback and task link appear on the board. Reopen the
coordinator and check that the worker result is available on the next user
turn; reopening alone does not start a turn. **Enter** on the worker opens the
same saved conversation without resending a brief or repeating an effect.

See [the test commands](../durable/README.md) for disposable provider, Rex and
crash tests.

## Uninstall

Stop the worker host and run `pi remove "/absolute/path/to/packages/pi/projects"`.
This leaves the local registry, worker databases and Pi transcripts in place.
