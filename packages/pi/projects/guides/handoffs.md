# Send a handoff

Each project keeps its own coordinator and workers. A chat in another
project—or in no project at all—can send a question or result to a
coordinator without joining that project. To find a project slug, open
`/projects` and use **Tab** to switch scope. Handoffs work between saved
chats on the same machine. Read-only research workers still report to their
own coordinator.

```text
/project send release The audit is ready. One change needs a decision.
```

Open `/project inbox`, or press **h** in `/projects` for **this chat’s**
inbox, regardless of which row is selected. **Enter** reads, **PgUp/PgDn**
page through long messages, and **Tab** switches between Inbox and Sent.
**r** opens a reply to the original sender; submitting the editor sends
it and returns to the message. **Esc** backs out to the inbox, then to
where you opened it. You can also use `/project reply <id> <message>`.

You can ask Pi to draft and send a handoff. It shows the recipient and
message for approval before sending.

Handoffs stay in the local inbox even if the recipient is closed. The next
prompt in that chat includes up to eight new handoffs; later prompts pick
up the rest. Delivery is tracked per conversation branch. Opening a
handoff in Inbox clears its unread badge; it still reaches the conversation.
Sending one doesn't wake the recipient, grant permission, or share either
chat's transcript. The browser shows counts; read and reply in Pi.
