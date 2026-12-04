# How Pi Projects works

Give the coordinator an outcome rather than managing a set of terminals.
It records a task, sends focused briefs to workers, and puts their reports
back into context. Tasks can exist without chats and outlive the workers
that helped with them.

```text
Outcome → Coordinator → Task ────────────────→ Verified result
              │          │                          │
              │          └─ linked worker chats     └─ Library note
              │                   │
              └── reports / blockers / answers
```

| Part | Responsibility |
| --- | --- |
| **Pi** | Owns native coordinator and manual chats. |
| **Durable worker host** | Owns delegated workers, their runs, decision receipts and SQLite history, independent of terminal attachments. |
| **Projects** | Keeps tasks, linked workers, reports, decisions and handoffs in a local registry. The full-screen board, Rex sidebar and browser read the same registry without waking a model. |
| **Rex** | Gives each project a named session in the same running app. It owns placement and focus, not membership or history. |

## Work, attention, and decisions

The coordinator owns the outcome, scope, and next action. By default, it
assigns implementation and checks to a separate named worker. Read-only
discovery can inform the assignment but doesn't replace it. When edits are
needed, the coordinator proposes a focused writable assignment for your
approval. It can work directly when that makes sense, but it tells you why,
including when delegation is blocked.

After dispatch, the coordinator tells you which named workers launched,
what each is doing, and where to see their reports and blockers (`/projects`).
It calls out failed, cancelled, or unconfirmed launches and ends the turn
without waiting by default. If you need a result in the same turn, it makes
one bounded check rather than polling until work finishes.

The worker reports where to review the diff (a change ID, patch, or checkout
and changed paths), which checks ran and their results, and what's unresolved.
The coordinator reviews the result and integrates or publishes it only when
authorized. A blocked worker can report a concrete question even when its
tab is hidden. **Ready to read** is chat activity; **Done** is an explicit
task update with verification.

Reports appear on the board without starting another coordinator turn.
On your next prompt, the coordinator gets unseen reports as model context,
not as chat output. Read the originals in `/projects`. The coordinator can
help you decide what to do about blockers and, with approval, send your
answer to the same worker without opening its tab.

Ask the coordinator to distill a result, position, or design into the
**Library**. Entries can link to the task and to a full document in a repo.
Drafts are visible as drafts; accept a decision explicitly before treating
it as the current position.

An [addressed handoff](handoffs.md) can come from another project or a
standalone chat. It doesn't change memberships or authorize new work.

For Durable workers, **Park** and **Close** leave execution in the host;
**Stop** explicitly interrupts the active run. Reopening only reconnects to
history and live output. For native manual chats, **Close** keeps the saved
transcript and **Leave** removes the project link.
