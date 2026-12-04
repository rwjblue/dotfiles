# Pi Projects

**Give a coordinator an outcome. Track its workers, decisions, and results
without reading every chat.**

Coordinators and manually opened chats use ordinary Pi. Delegated workers run
in a local Durable host with their own saved conversations. In Rex, each
project gets a named session with **Coordinator** as its first tab.

[Watch the walkthrough](guides/media/project-workflow.mp4)

## Install

Requires [Pi](https://pi.dev/) 1.7 or later and Node.js 22.19 or later.
From this package directory (`packages/pi/projects` in this checkout):

```sh
pi install "$PWD"
```

For a one-off trial, run `pi -e /path/to/packages/pi/projects/projects.ts`.
If the extension was previously installed as a standalone source, remove
that entry first to avoid loading it twice. For delegated workers, also
[install and start the local host](durable/README.md).

## Quickstart in Rex

1. Run `/project new release` from any Pi terminal, including a blank one.
   From the shell, use `pi '/project new release'`. No previous conversation
   or model call is needed. The new chat becomes the **Coordinator** tab
   in the **release** Rex session. To bring an existing chat instead, run
   `/project create release` in that chat.
2. Give it an outcome: “Verify the preview rollout. Have two workers check
   staging and builds independently, then summarize what still needs a
   decision.” The coordinator tracks the task and dispatches named workers
   without opening tabs.
3. Run `/projects` for the attention inbox. Press **b** for blockers, **r**
   for results, or **Space** for details. Wider panes show a passive preview.
   **2** is Tasks, **3** is Library, **Tab** picks a project, and **m** lists
   available actions. **w** opens the web library via Rex.
4. Answer in the coordinator, or press **Enter** on a worker to show its
   named tab. **p** parks it from the board; Ctrl+D detaches a Durable worker
   without stopping it.
   `/project coordinator` or **c** on the board returns to your coordinator.
5. Ask the coordinator to keep a decision or design in the **Library**.
   Review its rationale and use `/project accept <entry-id>` to adopt it.
6. When finished, quit any still-open workers, then run `/project close`
   from the coordinator. This archives the project and quits that chat.
   Find it with `/projects --archived` or restore it with
   `/project reopen release`.

## Resume an existing project

From an interactive shell, run `pi '/project coordinator release'` with your
project’s slug, or enter `/project coordinator release` in Pi. The launcher can
be blank or untracked. In Rex, Projects focuses the existing Coordinator tab or
restores it; outside Rex, Pi switches to the saved chat if it isn’t already
open. If it is open, return to that terminal rather than opening a duplicate.
To reactivate an archived project, explicitly use `/project reopen release`.

## Without Rex

Run `/project new release` from a blank or existing Pi terminal. Pi switches
to the new coordinator. In a second terminal, start a saved chat and use
`/project join release`. Tasks, the library, reports and handoffs are the
same. The board can resume a closed chat in the current terminal. If it's
already live, return to its original terminal. Launching detached workers and
turning them into named tabs requires Rex.

## In the browser

Run `/project library` for a private link to the live library. In Rex it opens
on the viewing device through Rex’s localhost forwarding. To keep the
dashboard available independently of Pi, run `node board.mjs --web` from the
package directory. Use the project selector to see tasks, library notes, and
reports, including for archived projects.

- [How Pi Projects works](guides/how-it-works.md)
- [Use Pi Projects in Rex](guides/rex.md)
- [Browse tasks and decisions](guides/dashboard.md)
- [Send a handoff to another project](guides/handoffs.md)
- [Storage, recovery, and uninstall](guides/storage.md)
