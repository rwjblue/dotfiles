import { randomUUID } from "node:crypto";
import { canonical, digest, expect, POLICY, uuid, validateAuthorization, workspace } from "./durable-protocol.mjs";

export const durableSchema = `
  CREATE TABLE IF NOT EXISTS durable_workers (
    worker TEXT PRIMARY KEY REFERENCES chats(id), scope TEXT NOT NULL, dispatch TEXT UNIQUE NOT NULL,
    status TEXT NOT NULL DEFAULT 'queued', question TEXT, detail TEXT, host_pid INTEGER
  );
  CREATE TABLE IF NOT EXISTS durable_intents (
    id TEXT PRIMARY KEY, worker TEXT NOT NULL REFERENCES durable_workers(worker),
    intent TEXT NOT NULL, task_revision INTEGER NOT NULL, approver TEXT, expires INTEGER NOT NULL, receipt TEXT
  );
  CREATE TABLE IF NOT EXISTS durable_handbacks (
    id TEXT PRIMARY KEY, worker TEXT NOT NULL REFERENCES durable_workers(worker), state TEXT NOT NULL, note TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS durable_reviews (
    question TEXT PRIMARY KEY, worker TEXT NOT NULL REFERENCES durable_workers(worker),
    request TEXT NOT NULL, state TEXT NOT NULL, reason TEXT NOT NULL, command TEXT
  );
  CREATE INDEX IF NOT EXISTS durable_reviews_worker ON durable_reviews(worker);
`;

export function durableRegistry({ statement, tx, row, project, work, activeCoordinator, now, line }) {
  const table = id => statement("SELECT * FROM durable_workers WHERE worker=?").get(id);
  const all = () => statement("SELECT worker, scope, dispatch FROM durable_workers ORDER BY worker").all();
  const binding = id => {
    const r = table(id);
    return r && { scope: JSON.parse(r.scope), dispatch: r.dispatch };
  };
  const intent = id => {
    const r = statement("SELECT * FROM durable_intents WHERE id=?").get(id);
    return r && { command: JSON.parse(r.intent), revision: r.task_revision, approver: r.approver, expires: r.expires, receipt: r.receipt && JSON.parse(r.receipt) };
  };
  function assignment(worker, kind, data) {
    const r = row(worker);
    const record = r?.project && project(r.project);
    const scope = binding(worker)?.scope;
    if (!scope || !record || record.name !== scope.project || record.coordinator !== scope.parent ||
        r.parent !== scope.parent || r.task !== scope.task || r.mode !== scope.mode || r.cwd !== scope.cwd || scope.policy !== POLICY) {
      throw new Error("Worker scope no longer matches the original assignment.");
    }
    const task = work.task(scope.task, scope.project);
    if (kind !== "stop" && !(kind === "recover" && data?.action === "discard")) {
      if (record.archivedAt !== null || task.status === "done") throw new Error("Reopen the project and task before continuing the worker.");
      if (canonical(workspace(scope.cwd)) !== canonical(scope.workspace)) throw new Error("The approved checkout has changed.");
    }
    return { scope, task };
  }
  function save(command, revision, approver = null) {
    if (!uuid(command.id) || !uuid(command.worker)) throw new Error("Invalid worker command identity.");
    const saved = intent(command.id);
    if (saved) {
      if (canonical(saved.command) !== canonical(command)) throw new Error("Command already names other intent.");
      return;
    }
    statement("INSERT INTO durable_intents(id,worker,intent,task_revision,approver,expires) VALUES(?,?,?,?,?,?)")
      .run(command.id, command.worker, canonical(command), revision, approver, now() + 15 * 60_000);
  }
  const review = id => statement("SELECT * FROM durable_reviews WHERE question=?").get(id);
  return {
    binding, intent,
    // A host restart never replays a model request or auto-admits a previously
    // reviewed command. The original question and any host receipt remain.
    interruptReviews() {
      statement(`UPDATE durable_reviews SET state=CASE state WHEN 'delivering' THEN 'unconfirmed' ELSE 'escalated' END,
        reason='Host stopped during review; check the original question and receipt.' WHERE state IN ('reviewing','delivering')`).run();
    },
    beginReview(worker, view) {
      const q = view.question;
      if (!q || q.kind !== "permission" || view.effect || view.stopping || view.paused || q.deadline <= now()) return;
      return tx(() => {
        if (review(q.id) || binding(worker)?.scope.authorization?.mode !== "reviewed") return;
        let current;
        try { current = assignment(worker, "decide"); }
        catch { return; } // The board still projects the unresolved question.
        const { scope, task } = current;
        if (!scope.authorization.tools.includes(q.name) || q.scopeHash !== digest(scope)) return;
        const dispatch = intent(binding(worker).dispatch);
        if (!dispatch?.receipt || dispatch.receipt.state !== "applied") return;
        const request = { worker, expected: expect(view), taskRevision: task.updated, deadline: q.deadline, scopeHash: digest(scope) };
        statement("INSERT INTO durable_reviews VALUES(?,?,?,?,?,NULL)")
          .run(q.id, worker, canonical(request), "reviewing", "Coordinator is reviewing the exact tool request.");
        return { ...request, model: dispatch.command.data.model, brief: dispatch.command.data.text, scope, name: q.name, args: q.args };
      });
    },
    saveReview(request, verdict, view) {
      return tx(() => {
        const qid = request.expected.question;
        const record = review(qid);
        if (record?.state !== "reviewing" || record.worker !== request.worker) throw new Error("Review is no longer pending.");
        if (verdict.decision === "escalate") {
          statement("UPDATE durable_reviews SET state='escalated',reason=? WHERE question=?").run(verdict.reason, qid);
          return;
        }
        if (!["allow", "deny"].includes(verdict.decision)) throw new Error("Invalid review decision.");
        const { scope, task } = assignment(request.worker, "decide");
        const saved = JSON.parse(record.request);
        if (saved.taskRevision !== task.updated || saved.deadline <= now() || saved.scopeHash !== digest(scope) ||
            view.paused || view.effect || view.stopping || canonical(saved.expected) !== canonical(expect(view)) ||
            !scope.authorization?.tools.includes(view.question?.name)) throw new Error("The reviewed request changed or expired.");
        const command = { id: randomUUID(), worker: saved.worker, kind: "decide", expected: saved.expected,
          data: { allow: verdict.decision === "allow", review: qid } };
        save(command, saved.taskRevision);
        statement("UPDATE durable_reviews SET state='delivering',reason=?,command=? WHERE question=?")
          .run(verdict.reason, command.id, qid);
        return command;
      });
    },
    settleReview(qid, state, reason) {
      statement(`UPDATE durable_reviews SET state=?, reason=COALESCE(?,reason)
        WHERE question=? AND state IN ('reviewing','delivering')`).run(state, reason ?? null, qid);
    },
    authorizeFull(worker, tool) {
      const { scope } = assignment(worker, "effect");
      if (scope.authorization?.mode !== "full" || !scope.authorization.tools.includes(tool)) {
        throw new Error("Tool is outside the full-access assignment.");
      }
    },
    list: () => all().map(r => ({ scope: JSON.parse(r.scope), dispatch: r.dispatch })),
    // Called inside reserveWorkers' transaction, after the exact batch and
    // coordinator lease checks. No brief or credential goes through Rex.
    reserve(chat, task, text, model, thinkingLevel, expectedWorkspace, owner, authorization) {
      const scope = { id: chat.id, project: chat.project, parent: chat.parent, task: task.id,
        mode: chat.mode, cwd: chat.cwd, workspace: workspace(chat.cwd), policy: POLICY,
        ...(authorization ? { authorization: validateAuthorization(authorization) } : {}) };
      if (canonical(expectedWorkspace) !== canonical(scope.workspace)) throw new Error("Checkout changed after the preview.");
      const id = randomUUID();
      statement("INSERT INTO durable_workers(worker,scope,dispatch) VALUES(?,?,?)").run(chat.id, canonical(scope), id);
      save({ id, worker: chat.id, kind: "dispatch", expected: { rev: 0, run: null }, data: { text, model, thinkingLevel } }, task.updated, owner);
    },
    save(command, { parent, owner, revision } = {}) {
      return tx(() => {
        if (!["send", "steer", "follow-up", "answer", "decide", "stop", "recover"].includes(command.kind) || command.data?.review !== undefined) {
          throw new Error("Not a human worker command.");
        }
        const { task, scope } = assignment(command.worker, command.kind, command.data);
        if ((parent && activeCoordinator(parent, owner).id !== scope.parent) || (revision !== undefined && task.updated !== revision)) {
          throw new Error("Coordinator or task changed after approval.");
        }
        save(command, task.updated, parent ? owner : null);
      });
    },
    admit(id, { accepted = false } = {}) {
      const saved = intent(id);
      if (!saved) throw new Error("No saved human intent for this command.");
      const { scope, task } = assignment(saved.command.worker, saved.command.kind, saved.command.data);
      if (saved.revision !== task.updated) throw new Error("Task changed since the command was approved.");
      if (saved.expires <= now()) throw new Error("The saved approval expired; nothing sent.");
      if (saved.command.data?.review !== undefined) {
        const decision = review(saved.command.data.review);
        if (scope.authorization?.mode !== "reviewed" || decision?.command !== id || decision.worker !== scope.id ||
            !["delivering", "allowed", "denied"].includes(decision.state)) throw new Error("No current coordinator review for that intent.");
      }
      if (saved.approver && !accepted) activeCoordinator(scope.parent, saved.approver);
      return { scope, command: saved.command };
    },
    record(id, receipt) {
      if (receipt.id !== id || receipt.hash !== digest(intent(id).command)) throw new Error("Worker receipt does not match saved intent.");
      statement("UPDATE durable_intents SET receipt=? WHERE id=?").run(canonical(receipt), id);
    },
    expireDispatch(worker) {
      tx(() => {
        const r = table(worker);
        if (r?.status !== "queued") return;
        const saved = intent(r.dispatch);
        if (!saved || saved.receipt || saved.expires > now()) return;
        statement("UPDATE durable_workers SET status='interrupted',detail=? WHERE worker=?")
          .run("Dispatch approval expired; nothing sent.", worker);
        statement("UPDATE chats SET activity='interrupted',updated=MAX(updated+1,?) WHERE id=?").run(now(), worker);
      });
    },
    project(worker, view, pid) {
      tx(() => {
        const r = table(worker);
        if (!r) return;
        for (const { id, state, note } of view.handbacks) {
          const text = line(note, 1500);
          const saved = statement("INSERT OR IGNORE INTO durable_handbacks VALUES(?,?,?,?)").run(id, worker, state, text);
          if (!saved.changes) continue;
          statement("UPDATE chats SET report=?, report_id=?, note=?, updated=MAX(updated+1, ?) WHERE id=?")
            .run(state === "clear" ? null : state, state === "clear" ? null : id, state === "clear" ? null : text, now(), worker);
        }
        const question = view.question;
        const decision = question && review(question.id);
        const reviewing = ["reviewing", "delivering"].includes(decision?.state);
        const status = view.effect || view.stopping ? "interrupted" : question ? reviewing ? "working" : "needs-you" : view.paused ? "interrupted"
          : view.run ? "working" : view.failure && view.failure !== "aborted" ? "interrupted" : "idle";
        const detail = view.effect ? "An external effect may already have happened. Inspect and recover explicitly."
          : view.stopping ? "Stop was accepted but not confirmed. Recover explicitly."
          : question ? question.kind === "question" ? line(question.args.note, 1500)
            : reviewing ? `Coordinator reviewing: ${question.name}` : `Approval required: ${question.name}${decision ? ` · ${line(decision.reason, 150)}` : ""}`
          : view.paused ? "The Durable host restarted. Recover explicitly."
          : view.failure && view.failure !== "aborted" ? `Run interrupted: ${view.failure}.` : null;
        if (view.rev === 0) return;
        if (r.status === status && r.question === (question?.id ?? null) && r.detail === detail && r.host_pid === pid) return;
        statement("UPDATE durable_workers SET status=?,question=?,detail=?,host_pid=? WHERE worker=?")
          .run(status, question?.id ?? null, detail, pid, worker);
        statement("UPDATE chats SET activity=?, updated=MAX(updated+1, ?) WHERE id=?")
          .run(status === "idle" || status === "needs-you" ? "idle" : status, now(), worker);
      });
    },
    reports(parent) {
      return statement(`SELECT d.id AS report, d.worker AS chat, c.title, d.state, d.note FROM durable_handbacks d
        JOIN chats c ON c.id=d.worker WHERE c.parent=? AND d.state IN ('ready','done') ORDER BY d.rowid`).all(parent).map(row => ({ ...row }));
    },
  };
}
