# Use Pi Projects in Rex

Run Pi and the [Rex CLI](https://www.superlogical.com/rex/docs) on the same
host with a local Rex server. No Rex config changes are required.

## A session per project

Use `/project new release` from blank or existing Pi, or launch it directly
with `pi '/project new release'`. The new **release** session has a fresh
**Coordinator** tab; your starting panes stay where they were. To move an
existing chat into the project's Coordinator tab instead, use
`/project create release`. If automatic app selection isn't available,
switch to the named session in Rex.

Use `/project coordinator` from a worker, or `/project coordinator release`
from another project. On the board, **c** jumps to your Coordinator and
**g** jumps to the selected project’s Coordinator. Both focus a live chat
or restore the saved Coordinator as the first tab.
If the Rex session is gone, it creates the session again.

## Send work and drop in on a worker

Ask the coordinator to break an outcome into independent checks. It gives
each worker a brief, links it to the task, and starts it without opening
a tab. Read-only workers use read and report tools and need no approval.
For writable workers on one task and checkout, Pi shows one approval with
the worker names, task, and canonical checkout. Press **i** to inspect the
exact briefs, **y** to approve, or **Enter** to cancel by default. Approval
covers only that dispatch. Writable workers must also get approval for each
exact write, edit, or shell call. Neither mode is a sandbox.

| To do this | Use this |
| --- | --- |
| Read a worker's report and related task | Select the chat in `/projects` and press **Space** |
| Talk to a worker directly | Press **Enter** on the worker in the list to open its original saved chat or focus its live tab |
| Send an approved follow-up to a closed worker | Select it in `/projects` and press **Shift+C**, or run `/project continue <worker-id>` from its Coordinator |
| Hide or detach without stopping | **p** on the board, or Ctrl+D in the Durable terminal. Manual Pi chats still support `/project park`. |
| Start a manual worker | `/project worker <name>` or **n** on the coordinator’s board. **n** on an open task links the new worker to it. |
| Open the live Library to the right (or in your browser) | `/project library` or **w** on the board |
| Add a live terminal sidebar to this tab | `/project split` or `/project split all` |
| Finish a project | Quit all its workers, then `/project close` in the Coordinator; use `/project reopen <slug>` to resume |

The terminal sidebar is read-only: it keeps blockers, interruptions, results, and
in-flight work visible, including task blockers that have no worker yet.
Use Rex’s Go to Anything and pane history for tabs that are already visible.
Use `/projects` for hidden or closed chats and their reports.

### Talk to the same worker

Background dispatch does not create a Rex pane. **Enter** opens the standalone
terminal for the same Durable conversation, or focuses its existing pane.
It catches up on saved messages and shows live output without sending a prompt.
Closing or parking only detaches the terminal. Use `/stop` to stop the run.

Reply with `/answer` in the worker terminal, or give the coordinator a decision
and approve the exact answer it proposes. For a follow-up to the same worker,
use `/follow-up` in the terminal or **Shift+C** on the board. Neither
coordinator action opens a worker pane. A done task must be reopened before
continuing. A report is never permission to start work.

See [worker commands and recovery](../durable/README.md) for reconnecting,
checking receipts, and handling uncertain effects. Native manual chats still
open by saved transcript and do not become Durable workers.

## Leaf Library split

The split uses [dipxsy Leaf](https://leaf.dipxsy.app/)'s in-terminal browser,
not its window overlay. It needs macOS 13+ on the Rex **host**; a viewer
connected to that Mac from another device can still see the pane. No Leaf
palette plugin or Rex config reload is needed.

This dotfiles checkout pins Leaf at 0.20.3. To install just Leaf:

```sh
mise install --locked github:DeepanshuMishraa/leaf
mise which leaf
leaf --version
leaf browser --check
```

Pi looks for `leaf` on `PATH`, or uses `mise which leaf` if the binary
isn't on `PATH` yet. Use `/reload` to load the updated Projects extension.
If the running Pi can see neither program, start Pi from a shell with mise
active. If Projects was installed from a packaged copy rather than this
checkout, update that copy first. Reopening an existing
Library split after `/reload` keeps the same live page, including filters and
selection. Close it and reopen to start a fresh page. If a stopped Library
pane was left behind by Rex, close that pane before retrying.

Without a usable Leaf or on a non-Mac host, Rex can open the Library in the
viewing device's browser via private localhost forwarding. That fallback
requires Remote Control on the viewing app. Otherwise Pi shows a private link
for use on the host.

To update Leaf in the dotfiles, verify the new upstream release, change the
pin in `packages/mise/config.toml`, and refresh only its lock entries:

```sh
mise lock --global --platform macos-arm64,macos-x64,linux-arm64,linux-x64 github:DeepanshuMishraa/leaf
mise install --locked github:DeepanshuMishraa/leaf
```

Review the four platform URLs and checksums before installing. Leaf isn't part
of `up:ai`.
