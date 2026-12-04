# Browse tasks and decisions

Run `/projects` in Pi. It starts at **All projects** (active projects and
their linked chats only) and remembers your place in that chat. Run
`/projects all` or `/projects release` to start fresh. Use
`/projects --archived` to browse finished projects. **Esc** goes back a
level; **q** leaves the board without quitting Pi or archiving anything.

| View | What you can see |
| --- | --- |
| **Overview** | Needs you, Interrupted, Ready to read, In flight, and Recently done. Quiet chats and project links are below the work queues. |
| **Tasks** | Outcomes, owners, next actions, verification, and linked workers. |
| **Library** | Distilled summaries, positions and designs, linked to their tasks and sources. |

| To do this | Use this |
| --- | --- |
| Triage a blocker or result | **b** for Needs you, **r** for Ready to read. **Space** opens details; **a** marks a visible ready report seen. |
| Visit a chat and get back | **Enter** opens or focuses a chat without starting a worker turn. **c** goes to your Coordinator; **g** goes to the selected project’s Coordinator. |
| Find a task or decision | **1–3** switch views. **/** finds, **Enter** opens the match, and **Tab** keeps the filter without opening it. **f** filters by queue or status; **0** clears both filters. |
| Follow related work | **Enter** reads a task or note. **l** lists its links; **Enter** reads the selected link or **o** jumps straight to a chat. |
| Switch scope | **Tab** picks a project, **s** drills into the selected item’s project, and **Shift+Tab** returns to All projects. |
| Read handoffs | **h** opens this chat’s inbox, including from a standalone Pi chat. **Esc** returns to the board. |
| Start a fresh project | **Shift+N**, or `/project new <slug>`. |
| Open the browser Library | **w** opens the board’s scope. `/project library [slug]` opens the current or named project; `/project library --all` starts at Active projects. |
| Archive and quit | From the coordinator, press **x** and confirm, or run `/project close`. Quit other project chats, including parked workers, first. `/project reopen <slug>` restores the same project. |

On a wide pane, the inspector previews the selected record without marking
anything seen. Narrow panes use the same list and keys. Press **m** for
available actions and **?** for keys; the board and inbox honor Pi’s selection
bindings. To adopt a library draft in the coordinator, run `/project accept <entry-id>`.
Use `/project supersede <entry-id>` once an older position is no longer current.

## Optional worker completion notices

Completion notices are off by default. In the project's coordinator terminal,
run `/project notifications on` and confirm to enable them for that project.
`/project notifications off` stops reviews and drops queued notices. Archiving
also turns them off; reopening does not opt you back in.

Only a linked worker's new `project_report` handback (`ready` or `done`)
qualifies, and only once Pi has successfully settled the final run. A
fresh handback can follow recovered tool errors, but a later tool error
invalidates it. Ordinary activity, `/project done`, questions, handoffs, and past
reports stay on the board without a review. If the coordinator is busy, the
review waits. Nothing starts or reopens a chat.

Pi sends only the handback and its linked task outcome (if any) to the
coordinator's selected model, in a short request with no tools or chat
history. Most results should be quiet. A useful result gets one short
notice pointing to `/projects`, not a copy of the report, a verified finding,
or a new chat turn. The normal board and inbox receipts are unchanged.

An unclaimed notice can survive `/reload`; quitting or switching chats drops
the old attachment's queue. Each completion is claimed durably before review
and never retried. It stays quiet if the report has already been seen or
superseded, or if the model is unavailable, fails, or times out.

## Open in a browser

On a macOS Rex host with [Leaf](https://leaf.dipxsy.app/), `/project library`
opens a WebKit browser in a terminal split to the right. Reopening the same
scope in the same tab focuses the existing split. The split owns its own
loopback dashboard and stays live when Pi quits or reloads; close the split
to stop both the browser and dashboard. See [Rex setup](rex.md#leaf-library-split).

If the split isn't available, `rex open` forwards the local port and opens
the viewer’s browser. Outside Rex, or if forwarding fails, Pi shows a
private localhost link. That fallback dashboard lives until you quit or
reload that Pi session.

To keep a dashboard running independently of Pi, run from the package directory:

```sh
node board.mjs --web
```

![Browser Library showing an accepted rollout decision and its linked task.](media/browser-dashboard.webp)

Open the printed link on this machine. Use `--project=release` to start in
one project. This is a starting filter, not an access boundary: the link
can switch to any project in the registry, including archives. The dashboard
keeps up with tasks, notes, and chat activity even when Pi is closed.
**Ctrl+C** stops it.

The board's only write is **Mark seen**, which clears a result badge
without dropping the report. It doesn't see transcripts, start model calls,
or operate Rex tabs. The link grants access to curated library notes,
worker reports, and checkout paths, so keep it private. Read addressed
handoffs and open chats in Pi.
