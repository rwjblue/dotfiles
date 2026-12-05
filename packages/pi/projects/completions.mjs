import { randomUUID } from "node:crypto";

export const completionSchema = `
  CREATE TABLE IF NOT EXISTS project_completion_opt_ins (
    project TEXT PRIMARY KEY REFERENCES projects(name), approval TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS worker_completions (
    worker TEXT PRIMARY KEY REFERENCES chats(id), receipt TEXT UNIQUE NOT NULL,
    project TEXT NOT NULL REFERENCES project_completion_opt_ins(project) ON DELETE CASCADE,
    parent TEXT NOT NULL REFERENCES chats(id), task TEXT REFERENCES project_tasks(id),
    kind TEXT NOT NULL CHECK(kind IN ('ready', 'done')), completed_at INTEGER NOT NULL,
    claimed_by TEXT
  );
  CREATE INDEX IF NOT EXISTS completions_by_parent ON worker_completions(parent, claimed_by, completed_at);
`;

/** @typedef {{receipt: string, project: string, parent: string, task: string | null,
 * kind: "ready" | "done", approval: string}} CompletionCandidate */
/** @typedef {{receipt: string, title: string, taskOutcome: string | null,
 * kind: "ready" | "done", note: string}} WorkerCompletion */

export function createCompletions({ statement, tx, row, project, now, isLive }) {
  function coordinator(id, owner) {
    const self = row(id);
    const record = self?.project && project(self.project);
    return owner && self?.owner === owner && isLive(self) && record?.coordinator === id && record.archivedAt === null
      ? self : undefined;
  }
  const approval = (name) => statement("SELECT approval FROM project_completion_opt_ins WHERE project=?").get(name)?.approval;

  // Signal metadata and the board receipt are separate. Only a still-current,
  // unacknowledged handback from the same link is eligible for disclosure.
  const eligible = `SELECT c.receipt, w.title, c.kind, w.note, t.outcome AS taskOutcome
    FROM worker_completions c JOIN chats w ON w.id=c.worker
    LEFT JOIN task_chats tc ON tc.chat=w.id
    LEFT JOIN project_tasks t ON t.id=tc.task AND t.project=w.project
    WHERE c.parent=? AND c.project=? AND w.project=c.project AND w.parent=c.parent
      AND t.id IS c.task AND w.report_id=c.receipt AND w.report=c.kind AND w.activity='ready'`;
  const next = (id, owner) => {
    const self = coordinator(id, owner);
    if (!self || self.activity === "working" || self.prompt) return;
    return statement(`${eligible} AND c.claimed_by IS NULL ORDER BY c.completed_at, c.worker LIMIT 1`).get(id, self.project);
  };

  return {
    // These settings are called only from the attached coordinator's UI command.
    setting(id, owner) {
      const self = coordinator(id, owner);
      if (!self) throw new Error("Use notifications in the attached, active project coordinator.");
      return Boolean(approval(self.project));
    },
    set(id, owner, enabled) {
      tx(() => {
        const self = coordinator(id, owner);
        if (!self) throw new Error("Use notifications in the attached, active project coordinator.");
        if (enabled) statement("INSERT INTO project_completion_opt_ins VALUES (?, ?) ON CONFLICT DO NOTHING").run(self.project, randomUUID());
        else statement("DELETE FROM project_completion_opt_ins WHERE project=?").run(self.project);
      });
    },
    // Called within the write transaction for a new, explicit tool report.
    /** @returns {CompletionCandidate | undefined} */
    candidate(worker, receipt, kind) {
      const record = worker?.project && project(worker.project);
      if (worker?.activity !== "working" || !worker.parent || worker.parent !== record?.coordinator || record.archivedAt !== null) return;
      const optIn = approval(worker.project);
      if (optIn) return { receipt, kind, approval: optIn, project: worker.project, parent: worker.parent, task: worker.task };
    },
    /** @param {string} id @param {string} owner @param {CompletionCandidate} candidate */
    publish(id, owner, candidate) {
      return tx(() => {
        const w = row(id);
        if (!w || w.owner !== owner || !isLive(w) || w.activity !== "ready" ||
            w.report_id !== candidate.receipt || w.report !== candidate.kind || w.project !== candidate.project ||
            w.parent !== candidate.parent || w.task !== candidate.task || approval(candidate.project) !== candidate.approval) return false;
        const parent = row(candidate.parent);
        if (!parent?.owner || coordinator(parent.id, parent.owner)?.project !== candidate.project) return false;
        return statement(`INSERT INTO worker_completions(worker, receipt, project, parent, task, kind, completed_at)
          VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT(worker) DO UPDATE SET receipt=excluded.receipt,
            project=excluded.project, parent=excluded.parent, task=excluded.task, kind=excluded.kind,
            completed_at=excluded.completed_at, claimed_by=NULL WHERE worker_completions.receipt<>excluded.receipt`)
          .run(id, candidate.receipt, candidate.project, candidate.parent, candidate.task, candidate.kind, now()).changes === 1;
      });
    },
    /** @returns {WorkerCompletion | undefined} */
    claim(id, owner) {
      if (!next(id, owner)) return; // No write lock for an empty queue.
      return tx(() => {
        const completion = next(id, owner);
        if (!completion) return;
        statement("UPDATE worker_completions SET claimed_by=? WHERE receipt=?").run(owner, completion.receipt);
        return completion;
      });
    },
    /** @param {string} id @param {string} owner @param {WorkerCompletion} completion */
    current(id, owner, completion) {
      const self = coordinator(id, owner);
      if (!self || self.activity === "working" || self.prompt) return false;
      const current = statement(`${eligible} AND c.receipt=? AND c.claimed_by=?`).get(id, self.project, completion.receipt, owner);
      return current && current.taskOutcome === completion.taskOutcome;
    },
    // Within attachment changes: keep dedupe markers, but do not replay mail
    // queued for an attachment that quit or died. Clean /reload is exempt.
    discard(parent, owner) {
      statement("UPDATE worker_completions SET claimed_by=? WHERE parent=? AND claimed_by IS NULL").run(owner, parent);
    },
    archive(name) {
      statement("DELETE FROM project_completion_opt_ins WHERE project=?").run(name);
    },
  };
}
