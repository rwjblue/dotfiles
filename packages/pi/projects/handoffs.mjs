import { randomUUID } from "node:crypto";

export const handoffSchema = `
  CREATE TABLE IF NOT EXISTS handoffs (
    id TEXT PRIMARY KEY, sender TEXT NOT NULL REFERENCES chats(id), sender_project TEXT, sender_title TEXT NOT NULL,
    recipient TEXT NOT NULL REFERENCES chats(id), recipient_project TEXT, recipient_title TEXT NOT NULL,
    note TEXT NOT NULL, reply_to TEXT REFERENCES handoffs(id), sent_at INTEGER NOT NULL, read_at INTEGER,
    request TEXT UNIQUE
  );
  CREATE INDEX IF NOT EXISTS handoff_inbox ON handoffs(recipient);
  CREATE INDEX IF NOT EXISTS handoff_sent ON handoffs(sender);
  CREATE INDEX IF NOT EXISTS handoff_unread ON handoffs(recipient) WHERE read_at IS NULL;
`;

export const handoffLimit = 1500;
export function handoffText(text) {
  const note = (text ?? "").replace(/\r\n?/g, "\n").split("\n")
    .map((part) => part.replace(/[\p{Cc}\p{Cf}]/gu, " ")).join("\n").trim();
  if (!note) throw new Error("Write a handoff message.");
  if (note.length > handoffLimit) throw new Error(`Keep the handoff to ${handoffLimit} characters.`);
  return note;
}

/** @typedef {{id: string, sender: string, senderProject: string | null, senderTitle: string,
 * recipient: string, recipientProject: string | null, recipientTitle: string,
 * note: string, replyTo: string | null, sentAt: number, read: boolean}} Handoff */
/** @typedef {{sender: string, owner: string, project?: string, replyTo?: string, note: string, key?: string}} HandoffRequest */

/** @param {Record<string, any>} row @returns {Handoff} */
function message(row) {
  return {
    id: row.id, sender: row.sender, senderProject: row.sender_project, senderTitle: row.sender_title,
    recipient: row.recipient, recipientProject: row.recipient_project, recipientTitle: row.recipient_title,
    note: row.note, replyTo: row.reply_to, sentAt: row.sent_at, read: row.read_at !== null,
  };
}

export function createHandoffs({ statement, tx, row, project, now }) {
  function owned(id, owner) {
    const chat = row(id);
    if (!chat || chat.owner !== owner) throw new Error("This attachment no longer owns the chat.");
    return chat;
  }

  /** @param {HandoffRequest} spec */
  function resolve(spec) {
    const sender = owned(spec.sender, spec.owner);
    if (sender.mode === "read-only") throw new Error("Read-only workers report to their own coordinator.");
    if (Boolean(spec.project) === Boolean(spec.replyTo)) throw new Error("Choose either a project or an incoming handoff to reply to.");
    const note = handoffText(spec.note);
    let original;
    let recipient;
    if (spec.replyTo) {
      const prefix = spec.replyTo.toLowerCase();
      if (!/^[a-f0-9-]{8,36}$/.test(prefix)) throw new Error("Use the handoff ID shown in the inbox.");
      const replies = statement("SELECT * FROM handoffs WHERE recipient=? AND substr(id, 1, ?) = ? LIMIT 2")
        .all(sender.id, prefix.length, prefix);
      if (replies.length !== 1) throw new Error("No single incoming handoff matches that ID.");
      original = replies[0];
      recipient = row(original.sender);
    } else {
      const destination = project(spec.project);
      if (!destination) throw new Error(`No project named ${spec.project}.`);
      recipient = row(destination.coordinator);
    }
    if (!recipient) throw new Error("The destination chat is no longer registered.");
    if (recipient.project && project(recipient.project)?.archivedAt != null) {
      throw new Error("The destination project is archived.");
    }
    if (recipient.id === sender.id) throw new Error("You can't send a handoff to the same chat.");
    return { sender, recipient, replyTo: original?.id ?? null, note };
  }

  return {
    /** @param {HandoffRequest} spec */
    preview(spec) {
      const { recipient, note } = resolve(spec);
      return { recipient: recipient.id, label: recipient.project ? `${recipient.project} / ${recipient.title}` : recipient.title, note };
    },

    /** @param {HandoffRequest} spec @param {string} [expectedRecipient] @returns {Handoff} */
    send(spec, expectedRecipient) {
      return tx(() => {
        const { sender, recipient, replyTo, note } = resolve(spec);
        if (expectedRecipient && recipient.id !== expectedRecipient) throw new Error("The destination changed. Confirm a new handoff.");
        const request = spec.key ? JSON.stringify([sender.id, spec.key]) : null;
        const previous = request && statement("SELECT * FROM handoffs WHERE request=?").get(request);
        if (previous) {
          if (previous.recipient !== recipient.id || previous.reply_to !== replyTo || previous.note !== note) {
            throw new Error("This tool call already sent a different handoff.");
          }
          return message(previous);
        }

        const id = randomUUID();
        statement(`INSERT INTO handoffs
          (id, sender, sender_project, sender_title, recipient, recipient_project, recipient_title, note, reply_to, sent_at, request)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
          .run(id, sender.id, sender.project, sender.title, recipient.id, recipient.project, recipient.title, note, replyTo, now(), request);
        return message(statement("SELECT * FROM handoffs WHERE id=?").get(id));
      });
    },

    /** @param {number | null} before @returns {{rows: Handoff[], older: number | null}} */
    page(id, owner, sent = false, before = null) {
      owned(id, owner);
      const limit = 30;
      const column = sent ? "sender" : "recipient";
      const rows = before === null
        ? statement(`SELECT rowid, * FROM handoffs WHERE ${column}=? ORDER BY rowid DESC LIMIT ?`).all(id, limit + 1)
        : statement(`SELECT rowid, * FROM handoffs WHERE ${column}=? AND rowid<? ORDER BY rowid DESC LIMIT ?`).all(id, before, limit + 1);
      return { rows: rows.slice(0, limit).map(message), older: rows.length > limit ? rows[limit - 1].rowid : null };
    },

    /** @param {string[]} receipts @returns {Handoff[]} */
    pending(id, owner, receipts) {
      owned(id, owner);
      return statement(`SELECT * FROM handoffs WHERE recipient=? AND id NOT IN (SELECT value FROM json_each(?))
        ORDER BY rowid LIMIT 8`).all(id, JSON.stringify(receipts)).map(message);
    },

    markRead(id, owner, handoffId) {
      return statement(`UPDATE handoffs SET read_at=? WHERE id=? AND recipient=? AND read_at IS NULL
        AND EXISTS (SELECT 1 FROM chats WHERE id=? AND owner=?)`)
        .run(now(), handoffId, id, id, owner).changes === 1;
    },
  };
}
