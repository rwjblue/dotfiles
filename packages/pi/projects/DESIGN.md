# Pi Projects: two local prototypes

These are the original prototype notes. For the current workflow and
architecture, see [How Pi Projects works](guides/how-it-works.md).

**Keep one ordinary Pi chat per project. Give it a durable list of focused
chats, their results, and the decisions they need from you. Use Rex to move
between chats, not as the source of truth for the project.**

## What already exists

| Option | Reuse or learn from |
| --- | --- |
| [Pi Pocket](https://github.com/TannerMidd/pi-pocket) | Closest product match: Pi Durable, linked Agent Teams, and a Priority inbox. Try it if changing clients is acceptable. Its own host and extension API do not make ordinary Pi/Rex sessions members of those teams. |
| [pi-rex-subagent](https://github.com/Wade11s/pi-rex-subagent) | Closest worker transport: real Rex-hosted Pi TUIs, file inbox, steering, and stop confirmation. Prefer evaluating this adapter over building a second message queue. A worker outlives the parent while Rex owns it; this is not checkpoint recovery after process death. |
| [Durable Subagents](https://github.com/purboo/pi-durable-subagents) | Closest CLI orchestration package: separate restartable worker runtime, durable questions, async parent delivery, and writer locks. Evaluate as an alternative worker backend rather than making two owners for the same run. |
| [PI Dashboard](https://github.com/BlackBeltTechnology/pi-agent-dashboard) and [agenmux](https://github.com/snirt/agenmux) | Existing-session visibility is useful independently of orchestration. The former is a web interface; the latter is designed for tmux. |
| [Rex Activity](https://www.superlogical.com/rex/docs/build/program-status) | Pi already reports native activity. Use the existing terminal integration rather than re-emitting native alerts. The installed Rex has terminal blocks, not a general native dashboard block. The [community discussion](https://discord.com/channels/1546797889009881158/1565834571310956686) also distinguishes worker completion from a request that needs the human. |

## Plan

1. **Registry and read model.** Record Pi lifecycle state by session ID and
   retain explicit reports separately. Tests: interrupted vs. ready, prompt
   vs. running, membership persistence, duplicate ownership and dispatch.
2. **Rex/Pi workflow.** Add a live dashboard, one coordinator per project,
   attach/detach, worker launch, result pickup, and focus/reopen. Validate the
   real extension and a real Rex layout using disposable data.
3. **Pi Durable experiment.** Checkpoint a child waiting for a decision,
   kill/reopen the host, and prove the result reaches the same coordinator
   with a deduplicated reply. Evaluate against the same workflow.

## Boundaries

- **Conversation, work, and terminal are different.** A prototype row is one
  focused Pi conversation (one work item); a Rex block and a PID identify the
  current attachment, not the work. A project can span checkouts. Leaving Rex
  or detaching a project member never cancels a worker or deletes a transcript.
- **Activity is evidence, not intent.** A native UI prompt is *Needs you*
  while open. An explicit question persists after exit. A settled turn is
  *Ready to read*, not *Done*. A stale process is *Interrupted*, not proof it
  stopped. Don't classify prose or copy transcript contents to make badges.
- **The coordinator owns synthesis, not process lifetime.** The sidebar is
  observational; a worker's result is available through the overview tool
  and accompanies the next user-initiated coordinator turn once per branch.
  No hidden model turn, auto-approval, replay, or relaunch. Keep reports
  short and treat them as untrusted data.
- **One claimant.** Reserve the worker's UUID before the Rex call. The child
  claims it before work, and claims fence registry updates. An uncertain Rex
  response remains uncertain; no auto-retry. Ordinary Pi resumes its
  transcript, not a tool invocation. The Durable prototype tests checkpoint
  recovery; it doesn't promise exactly-once external side effects.
- **Local and opt-in.** No global config edit, server port, or network
  listener. No imported chat logs or provider credentials. Node SQLite in a
  private directory is the shared metadata store. Test with a separate store.
  Attach only the Pi processes where this extension was loaded.

## Pilot decision

Start with the Rex-native prototype. During a normal project, try three
focused workers, one actual question, a result pickup, and closing/reopening
the coordinator while work runs. Record missed asks, redundant notifications,
and clicks to reopen. Only adopt a worker backend if there's a real need for
steering or restart after process loss. Use Pi Pocket as the baseline before
taking on a second host and client.

Promote native questions and explicit reports before adding inference. If
real work needs several independent decisions per chat, give each decision
its own ID, history, and resolution, and add a reviewer view. If chat reopen
isn't enough, next test a real coding tool on the Durable backend: compare
safe resume before and after a side effect, and require a separate owner for
the writer process before exposing detach/reconnect. Don't make ordinary Pi
sessions migrate to that backend just to appear in the board.
