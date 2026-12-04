import { createHash, randomUUID } from "node:crypto";
import { chmodSync, mkdirSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, posix, win32 } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { createHandoffs, handoffSchema } from "./handoffs.mjs";
import { confirmedWorkerText, createWork, workSchema } from "./work.mjs";
import { chatTranscript } from "./resume.mjs";
import { createCompletions, completionSchema } from "./completions.mjs";

const LEASE_MS = 30_000;
const LAUNCH_MS = 60_000;
const workerLimit = 4;
const isDispatch = (ticket) => ticket?.startsWith("dispatch-");
const isResume = (ticket) => ticket?.startsWith("resume-");
const automated = (ticket) => isDispatch(ticket) || isResume(ticket);
/** @typedef {{title: string, brief?: string | null}} WorkerBrief */
/** @typedef {{parent: string, key: string, mode: "read-only" | "normal", task?: string | null, cwd?: string}} Reservation */
/** @typedef {"needs-you" | "interrupted" | "ready" | "working" | "queued" | "idle" | "done"} State */
/** @typedef {{ id: string, title: string, cwd: string, path: string | null, project: string | null,
 * parent: string | null, task: string | null, mode: string | null, state: State, live: boolean, attached: boolean,
 * block: string | null, note: string | null, updated: number, reportId: string | null,
 * reportState: State | null, reportNote: string | null, unreadHandoffs: number, answerPending: boolean,
 * delegated?: boolean, resumePrompt?: string | null }} Chat */
const states = ["needs-you", "interrupted", "ready", "working", "queued", "idle", "done"];

export function projectSlug(name) {
  if (typeof name !== "string" || !/^[a-z0-9][a-z0-9-]{0,63}$/.test(name)) throw new Error("Use a project slug like my-project.");
  return name;
}

export function defaultFile(env = process.env, platform = process.platform, home = homedir()) {
  const windows = platform === "win32";
  const path = windows ? win32 : posix;
  const override = env.PI_PROJECTS_DIR;
  if (override) {
    if (!path.isAbsolute(override)) throw new Error("PI_PROJECTS_DIR must be an absolute path.");
    return path.join(override, "board.sqlite");
  }
  const base = windows ? env.LOCALAPPDATA : env.XDG_STATE_HOME;
  const fallback = windows ? path.join(home, "AppData", "Local") : path.join(home, ".local", "state");
  return path.join(base && path.isAbsolute(base) ? base : fallback, "pi-projects", "board.sqlite");
}

export function livePid(pid) {
  try { process.kill(pid, 0); return true; }
  catch (err) { return err.code !== "ESRCH"; }
}

export function line(text, max = 180) {
  return [...(text ?? "").replace(/[\p{Cc}\p{Cf}\s]+/gu, " ").trim()].slice(0, max).join("");
}

export function openRegistry({ file = defaultFile(), now = Date.now, alive = livePid } = {}) {
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(file);
  try {
    chmodSync(file, 0o600);
    db.exec("PRAGMA busy_timeout=1500; PRAGMA foreign_keys=ON;");
    // On first open, upgrading to WAL can lose a race before busy_timeout
    // applies. Retry the upgrade briefly when Pi and the board start together.
    const deadline = Date.now() + 1500;
    const pause = new Int32Array(new SharedArrayBuffer(4));
    for (;;) {
      try { db.exec("PRAGMA journal_mode=WAL;"); break; }
      catch (err) {
        if ((err.errcode & 255) !== 5 || Date.now() >= deadline) throw err;
        Atomics.wait(pause, 0, 0, 25);
      }
    }
    db.exec(`
    CREATE TABLE IF NOT EXISTS projects (name TEXT PRIMARY KEY, coordinator TEXT UNIQUE NOT NULL);
    CREATE TABLE IF NOT EXISTS archived_projects (
      project TEXT PRIMARY KEY REFERENCES projects(name), archived_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS chats (
      id TEXT PRIMARY KEY, title TEXT NOT NULL, cwd TEXT NOT NULL, path TEXT,
      project TEXT REFERENCES projects(name), parent TEXT, mode TEXT, request TEXT, digest TEXT, brief TEXT,
      report TEXT, report_id TEXT, note TEXT, prompt TEXT, activity TEXT NOT NULL DEFAULT 'idle',
      owner TEXT, pid INTEGER, block TEXT, heartbeat INTEGER,
      launch TEXT, launch_at INTEGER, updated INTEGER NOT NULL, UNIQUE(request)
    );
    ${handoffSchema}
    ${workSchema}
    ${completionSchema}
    CREATE TABLE IF NOT EXISTS delegated_workers (
      worker TEXT PRIMARY KEY REFERENCES chats(id), parent TEXT NOT NULL, project TEXT NOT NULL,
      task TEXT NOT NULL, cwd TEXT NOT NULL, mode TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS worker_resumes (
      ticket TEXT PRIMARY KEY, worker TEXT NOT NULL REFERENCES chats(id), report TEXT NOT NULL UNIQUE,
      coordinator TEXT NOT NULL REFERENCES chats(id), approver TEXT NOT NULL,
      scope TEXT NOT NULL, prompt TEXT NOT NULL, attachment TEXT, accepted INTEGER
    );
    `);
  } catch (err) { db.close(); throw err; }
  const statement = (sql) => db.prepare(sql);
  const selectChats = `SELECT chats.*, (SELECT count(*) FROM handoffs
    WHERE recipient=chats.id AND read_at IS NULL) AS unread_handoffs,
    (SELECT tc.task FROM task_chats tc JOIN project_tasks t ON tc.task=t.id
      WHERE tc.chat=chats.id AND t.project=chats.project) AS task,
    EXISTS(SELECT 1 FROM delegated_workers d WHERE d.worker=chats.id AND d.parent=chats.parent AND d.project=chats.project
      AND d.mode=chats.mode AND d.cwd=chats.cwd AND d.task=(SELECT task FROM task_chats WHERE chat=chats.id)) AS delegated,
    EXISTS(SELECT 1 FROM worker_answers a WHERE a.question=chats.report_id AND a.accepted IS NULL
      AND a.coordinator=chats.parent AND a.attachment=chats.owner) AS answer_pending FROM chats`;
  const row = (id) => statement(`${selectChats} WHERE id = ?`).get(id);
  const project = (name) => statement(`SELECT p.name, p.coordinator, a.archived_at AS archivedAt
    FROM projects p LEFT JOIN archived_projects a ON a.project=p.name WHERE p.name=?`).get(name);
  function tx(fn) {
    db.exec("BEGIN IMMEDIATE");
    try { const value = fn(); db.exec("COMMIT"); return value; }
    catch (err) { db.exec("ROLLBACK"); throw err; }
  }

  const isLive = (r) => Boolean(r.owner && now() - r.heartbeat < LEASE_MS && alive(r.pid));
  /** @param {Record<string, any>} r @returns {Chat} */
  function view(r) {
    const attached = Boolean(r.owner && alive(r.pid));
    const live = attached && now() - r.heartbeat < LEASE_MS;
    const unconfirmed = r.activity === "queued" && r.launch_at !== null && now() - r.launch_at >= LAUNCH_MS;
    const briefPending = r.brief && r.activity !== "queued" && !(r.activity === "working" && live);
    const state = r.report === "needs-you" || (live && r.prompt) ? "needs-you"
      : r.activity === "working" ? live ? "working" : "interrupted"
      : unconfirmed || briefPending || r.activity === "interrupted" ? "interrupted"
      : r.report ?? r.activity;
    const note = r.report === "needs-you" ? r.note
      : live && r.prompt ? r.prompt
      : unconfirmed ? "Launch not confirmed. Check Rex before reopening."
      : briefPending ? "Brief not confirmed. Check the worker; use /project start to send it."
      // An ordinary turn can finish after an older report was acknowledged.
      : state === "ready" && !r.report ? null : r.note;
    return {
      id: r.id, title: r.title, cwd: r.cwd, path: r.path, project: r.project, parent: r.parent, task: r.task ?? null,
      mode: r.mode, state, live, attached, block: attached ? r.block : null,
      note, unreadHandoffs: r.unread_handoffs, answerPending: live && Boolean(r.answer_pending),
      ...(r.delegated ? { delegated: true } : {}),
      ...(live && (isResume(r.launch) || r.launch?.startsWith("interactive-resume-")) ? { resumePrompt: r.prompt } : {}),
      // Acknowledging a result clears the board badge, not the handoff.
      reportId: r.report_id, reportState: r.report ?? (r.report_id ? "ready" : null), reportNote: r.note, updated: r.updated,
    };
  }

  const work = createWork({ statement, tx, row, project, now, alive, chatState: (r) => view(r).state });
  const completions = createCompletions({ statement, tx, row, project, now, isLive });
  const intentStillOpen = (r) => project(r?.project ?? "")?.archivedAt == null &&
    !(r?.task && r.brief && work.task(r.task, r.project).status === "done");
  const fresh = (r) => r?.parent && r.request && !r.path && !r.owner && !r.report_id && r.activity === "queued";
  const launchPending = (r) => r?.launch_at != null && now() - r.launch_at < LAUNCH_MS;
  const reserveLaunch = (id, ticket) => statement("UPDATE chats SET launch=?, launch_at=?, updated=MAX(updated+1, ?) WHERE id=?")
    .run(ticket, now(), now(), id);
  // Keep the same project, parent, task revision, access, checkout and report from
  // preview through claim. Attachment/activity revisions are checked separately.
  function resumeScope(r) {
    if (!r?.delegated || !r.task || r.brief || !["normal", "read-only"].includes(r.mode) ||
        !r.report_id || !["needs-you", "ready", "done"].includes(r.report ?? "ready")) {
      throw new Error("Select a delegated worker with a saved handback and no pending brief.");
    }
    const record = project(r.project);
    if (record?.archivedAt !== null || record.coordinator !== r.parent) throw new Error("Use an active project and its original worker.");
    const task = work.task(r.task, r.project);
    if (task.status === "done") throw new Error("Reopen the task explicitly before continuing its worker.");
    const checkout = statSync(r.cwd, { bigint: true });
    if (!checkout.isDirectory() || realpathSync(r.cwd) !== r.cwd) throw new Error("The original worker checkout is no longer available at its saved path.");
    return { task, scope: JSON.stringify([r.project, r.parent, task.id, task.updated, r.mode, r.cwd,
      String(checkout.dev), String(checkout.ino), r.path,
      r.report_id, r.report, r.note]) };
  }
  function activeCoordinator(id, owner) {
    const r = row(id);
    if (!owner || r?.owner !== owner || !isLive(r) || project(r.project ?? "")?.coordinator !== id) {
      throw new Error("Continue from the attached project coordinator.");
    }
    return r;
  }
  function previewResume(id, owner, worker, question) {
    const self = activeCoordinator(id, owner);
    const r = row(worker);
    if (!r || r.parent !== id || r.project !== self.project) throw new Error("Choose a worker from this project.");
    if (r.owner && alive(r.pid)) throw new Error("The worker is already open. Use its chat directly; no continuation was sent.");
    if (launchPending(r)) throw new Error("A launch is pending. Check Rex and /projects before trying again.");
    if (question !== undefined && (r.report !== "needs-you" || r.report_id !== question)) throw new Error("The worker question changed. Re-read it before answering.");
    const { task, scope } = resumeScope(r);
    chatTranscript(r);
    if (statement("SELECT 1 FROM worker_resumes WHERE report=? UNION SELECT 1 FROM worker_answers WHERE question=?").get(r.report_id, r.report_id)) {
      throw new Error("A continuation was already saved for this report. Check the existing chat; it will not be replayed.");
    }
    return { chat: view(r), task, scope, updated: r.updated };
  }
  const resumeRow = (id, ticket) => statement("SELECT * FROM worker_resumes WHERE worker=? AND ticket=?").get(id, ticket);
  function validResume(r, request) {
    try { return request && activeCoordinator(request.coordinator, request.approver) && resumeScope(r).scope === request.scope; }
    catch { return false; }
  }
  /** @param {Reservation} spec @param {readonly WorkerBrief[]} workers @param {string | undefined} owner */
  function reserveWorkers({ parent, key, mode, task = null, cwd }, workers, owner, preview = false) {
    if (!workers.length || workers.length > workerLimit) throw new Error(`Choose 1–${workerLimit} workers.`);
    return tx(() => {
      const root = row(parent);
      const record = root?.project && project(root.project);
      if (!record || record.coordinator !== parent || (owner && (root.owner !== owner || !isLive(root)))) {
        throw new Error("Only an attached project coordinator can start a linked chat.");
      }
      if (record.archivedAt !== null) throw new Error("Reopen the archived project before creating a worker.");
      if (!workers.length || workers.length > workerLimit) throw new Error(`Choose 1–${workerLimit} workers.`);
      const assignment = task ? work.task(task, root.project) : null;
      const dir = cwd ?? root.cwd;
      const briefs = workers.map(({ title, brief = null }) => {
        const name = line(title);
        if (!name) throw new Error("Name the focused chat.");
        return { title: name, brief };
      });
      const plans = briefs.map(({ title, brief }, index) => {
        const intent = [title, brief, mode, ...(assignment || cwd ? [assignment?.id ?? null, dir] : [])];
        if (briefs.length > 1) intent.push(briefs); // Bind every slot to the exact whole batch.
        const digest = createHash("sha256").update(JSON.stringify(intent)).digest("hex");
        const request = JSON.stringify(index === 0 ? [parent, key] : [parent, key, index]);
        const existing = statement(`${selectChats} WHERE request=?`).get(request);
        if (existing && existing.digest !== digest) throw new Error("This worker request already has a different brief, title, or scope.");
        return { title, brief, digest, request, existing };
      });
      if (plans.some(({ existing }) => existing)) {
        if (!plans.every(({ existing }) => existing)) throw new Error("This worker batch is already reserved in part. Check /projects; no launch repeated.");
        return plans.map(({ existing }) => ({ ...view(existing), created: false }));
      }
      if (assignment?.status === "done") throw new Error("Delegate against an open task.");
      const slots = assignment ? briefs.filter(({ brief }) => brief).length : 0;
      if (slots) {
        const active = statement(`${selectChats} WHERE parent=? AND activity IN ('queued','working')`)
          .all(parent).map(view).filter((r) => r.state === "queued" || r.state === "working").length;
        if (active + slots > workerLimit) throw new Error(`This dispatch would exceed ${workerLimit} workers in flight. Collect their reports first.`);
      }
      if (preview) return [];
      return plans.map(({ title, brief, digest, request }) => {
        const id = randomUUID();
        statement(`INSERT INTO chats(id, title, cwd, project, parent, request, digest, brief, mode, activity, updated)
          VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, 'queued', ?)`)
          .run(id, title, dir, root.project, parent, request, digest, brief, mode, now());
        if (assignment) statement("INSERT INTO task_chats VALUES(?,?)").run(id, assignment.id);
        return { ...view(row(id)), created: true };
      });
    });
  }
  return {
    close: () => db.close(),
    work,
    completions,
    project,
    handoffs: createHandoffs({ statement, tx, row, project, now }),
    get(id) { const r = row(id); return r ? view(r) : undefined; },
    list: (name) => (name
      ? statement(`${selectChats} WHERE project = ?`).all(name)
      : statement(selectChats).all()
    ).map(view).sort((a, b) => states.indexOf(a.state) - states.indexOf(b.state) || b.updated - a.updated),
    /** @param {{id: string, owner: string, pid: number, cwd: string, path: string,
     * title: string, block?: string, launch?: string | null}} claim */
    claim({ id, owner, pid, cwd, path, title, block, launch = null }) {
      return tx(() => {
        const existing = row(id);
        if (launch && (!existing || existing.launch !== launch || !launchPending(existing) || !intentStillOpen(existing) ||
            (existing.path != null && existing.path !== path))) return false;
        if (!launch && (launchPending(existing) || (existing?.delegated && existing.path !== path))) return false;
        if (isDispatch(launch) && (!fresh(existing) || !existing.task || !existing.brief || existing.cwd !== cwd)) return false;
        if (isResume(launch)) {
          const request = resumeRow(id, launch);
          if (!request || request.attachment || existing.cwd !== cwd || !validResume(existing, request)) return false;
          try { chatTranscript(existing); } catch { return false; }
        }
        if (existing?.owner && existing.owner !== owner) {
          if (alive(existing.pid)) return false;
          completions.discard(id, existing.owner);
        }
        statement(`INSERT INTO chats(id, title, cwd, path, owner, pid, block, heartbeat, updated, launch)
          VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET
            owner=excluded.owner, pid=excluded.pid, block=excluded.block, path=excluded.path,
            title=excluded.title, heartbeat=excluded.heartbeat, prompt=NULL,
            launch=excluded.launch, launch_at=NULL, updated=MAX(chats.updated+1, excluded.updated),
            activity=CASE chats.activity WHEN 'working' THEN 'interrupted' WHEN 'queued' THEN 'idle' ELSE chats.activity END
        `).run(id, line(title), cwd, path, owner, pid, block ?? null, now(), now(), launch);
        if (isDispatch(launch)) statement("INSERT INTO delegated_workers VALUES(?,?,?,?,?,?)")
          .run(id, existing.parent, existing.project, existing.task, existing.cwd, existing.mode);
        if (isResume(launch)) statement("UPDATE worker_resumes SET attachment=? WHERE ticket=?").run(owner, launch);
        return true;
      });
    },
    heartbeat(id, owner) {
      statement("UPDATE chats SET heartbeat=? WHERE id=? AND owner=?").run(now(), id, owner);
    },
    rename(id, owner, title) {
      statement("UPDATE chats SET title=?, updated=MAX(updated+1, ?) WHERE id=? AND owner=?").run(line(title), now(), id, owner);
    },
    activity(id, owner, state) {
      statement("UPDATE chats SET activity=?, prompt=NULL, heartbeat=?, updated=MAX(updated+1, ?) WHERE id=? AND owner=?")
        .run(state, now(), now(), id, owner);
    },
    prompt(id, owner, title) {
      const prompt = title === null ? null : line(title);
      statement("UPDATE chats SET prompt=?, updated=MAX(updated+1, ?) WHERE id=? AND owner=? AND prompt IS NOT ?")
        .run(prompt, now(), id, owner, prompt);
    },
    release(id, owner, { keepCompletions = false } = {}) {
      tx(() => {
        const result = statement(`UPDATE chats SET owner=NULL, pid=NULL, block=NULL, prompt=NULL,
          activity=CASE activity WHEN 'working' THEN 'interrupted' ELSE activity END, launch=NULL, updated=MAX(updated+1, ?)
          WHERE id=? AND owner=?`).run(now(), id, owner);
        if (result.changes && !keepCompletions) completions.discard(id, owner);
      });
    },
    /** @param {string} id @param {string} owner @param {State | null} state @param {string | undefined} note
     * @param {{ handback?: boolean, priorHandback?: import("./completions.mjs").CompletionCandidate,
     * savedReport?: (receipt: string | null) => void }} options */
    report(id, owner, state, note, { handback = false, priorHandback, savedReport } = {}) {
      if (![null, "needs-you", "ready", "done"].includes(state)) throw new Error("Invalid report state.");
      const text = state ? line(note, 1500) : null;
      if (state && !text) throw new Error("Give the coordinator a question or result to return to.");
      return tx(() => {
        const chat = row(id);
        if (chat?.project && project(chat.project)?.archivedAt != null) throw new Error("Reopen the archived project before reporting.");
        const receipt = state ? randomUUID() : null;
        const saved = statement(`UPDATE chats SET report=?, report_id=?, note=?, updated=MAX(updated+1, ?),
          activity=CASE WHEN ? IS NOT NULL AND activity='interrupted' THEN 'idle' ELSE activity END
          WHERE id=? AND owner=?`).run(state, receipt, text, now(), state, id, owner);
        if (saved.changes) savedReport?.(receipt);
        if (!saved.changes || !receipt || !handback || (state !== "ready" && state !== "done")) return;
        // Keep issuing normal report receipts. An identical repeat in the
        // same run carries the pending handback forward, never a second one.
        if (chat.note === text && (chat.report ?? "ready") === state) {
          if (priorHandback && priorHandback.receipt === chat.report_id) return { ...priorHandback, receipt };
          return;
        }
        return completions.candidate(chat, receipt, state);
      });
    },
    /** @param {string} id @param {number} updated @param {string | null} reportId */
    seen(id, updated, reportId) {
      // Check the effective state (including native prompts) under the same
      // write lock. `updated` is a logical timestamp, not just wall time:
      // distinct turns and prompts can change a chat in the same clock tick.
      return tx(() => {
        const current = row(id);
        if (!current || current.updated !== updated || current.report_id !== reportId ||
          view(current).state !== "ready" || !["idle", "ready"].includes(current.activity)) return false;
        return statement("UPDATE chats SET report=NULL, activity='idle', updated=MAX(updated+1, ?) WHERE id=?")
          .run(now(), id).changes === 1;
      });
    },
    /** @param {string} name @param {{id:string, cwd:string, path:string, title:string}} chat */
    createProject(name, chat) {
      projectSlug(name);
      return tx(() => {
        if (project(name)) throw new Error("That project already exists. Open or reopen it instead.");
        statement("INSERT INTO projects VALUES (?, ?)").run(name, chat.id);
        statement("INSERT INTO chats (id, title, cwd, path, project, updated) VALUES (?, ?, ?, ?, ?, ?)")
          .run(chat.id, line(chat.title), chat.cwd, chat.path, name, now());
      });
    },
    closeProject(id, owner) {
      return tx(() => {
        const chat = row(id);
        const record = chat?.project && project(chat.project);
        if (!record || record.coordinator !== id || chat.owner !== owner) {
          throw new Error("Close a project from its coordinator.");
        }
        if (record.archivedAt !== null) return record.name;
        const others = statement(`${selectChats} WHERE project=? AND id<>?`).all(record.name, id);
        if (others.some((other) => view(other).attached ||
            (other.launch_at !== null && now() - other.launch_at < LAUNCH_MS))) {
          throw new Error("Quit the project's other chats first, including parked workers. /projects shows them.");
        }
        // The remaining launch tickets are expired. Invalidate them so a
        // delayed Rex launch cannot attach and send a brief after reopening.
        statement(`UPDATE chats SET launch=NULL, launch_at=NULL,
          activity=CASE activity WHEN 'queued' THEN 'interrupted' ELSE activity END,
          updated=MAX(updated+1, ?) WHERE project=? AND launch_at IS NOT NULL`).run(now(), record.name);
        statement("INSERT INTO archived_projects VALUES (?, ?)").run(record.name, now());
        completions.archive(record.name);
        return record.name;
      });
    },
    reopenProject(name) {
      return tx(() => {
        if (!project(name)) throw new Error(`No project named ${name}.`);
        return statement("DELETE FROM archived_projects WHERE project=?").run(name).changes === 1;
      });
    },
    attach(name, id, coordinator = false) {
      projectSlug(name);
      return tx(() => {
        const chat = row(id);
        if (!chat) throw new Error("This Pi session is not registered.");
        if (chat.project && chat.project !== name) throw new Error("Detach from the current project first.");
        const existing = project(name);
        if (existing?.archivedAt != null) throw new Error("Reopen the archived project before attaching chats.");
        if (coordinator && existing && existing.coordinator !== id) throw new Error("This project already has a coordinator.");
        if (coordinator && !existing) statement("INSERT INTO projects VALUES (?, ?)").run(name, id);
        if (!coordinator && !existing) throw new Error("Create the project in its coordinator chat first.");
        statement("UPDATE chats SET project=?, parent=?, updated=MAX(updated+1, ?) WHERE id=?")
          .run(name, coordinator || existing?.coordinator === id ? null : existing.coordinator, now(), id);
      });
    },
    detach(id) {
      return tx(() => {
        if (statement("SELECT 1 FROM projects WHERE coordinator=?").get(id)) {
          throw new Error("Cannot detach a project coordinator.");
        }
        statement("UPDATE chats SET project=NULL, parent=NULL, report=NULL, report_id=NULL, note=NULL, brief=NULL, updated=MAX(updated+1, ?) WHERE id=?")
          .run(now(), id);
      });
    },
    /** @param {Reservation & WorkerBrief} spec */
    reserve({ title, brief, ...spec }) { return reserveWorkers(spec, [{ title, brief }], undefined)[0]; },
    reserveWorkers,
    failReservation(id) {
      return statement("UPDATE chats SET activity='interrupted', updated=MAX(updated+1, ?) WHERE id=? AND activity='queued' AND launch_at IS NULL AND owner IS NULL")
        .run(now(), id).changes === 1;
    },
    beginOpen(id, launch) {
      return tx(() => {
        const r = row(id);
        if (!r || !intentStillOpen(r) || (r.owner && alive(r.pid)) || launchPending(r) || isResume(launch) ||
            (launch?.startsWith("manual-new.") && !fresh(r)) || (isDispatch(launch) && (!fresh(r) || !r.task || !r.brief))) return false;
        reserveLaunch(id, launch);
        return true;
      });
    },
    cancelOpen(id, launch) {
      tx(() => {
        const revoked = statement("UPDATE chats SET launch=NULL, launch_at=NULL WHERE id=? AND launch=? AND launch_at IS NOT NULL").run(id, launch);
        if (revoked.changes && isResume(launch)) statement("DELETE FROM worker_resumes WHERE ticket=? AND attachment IS NULL").run(launch);
      });
    },
    previewResume,
    /** @param {ReturnType<typeof previewResume>} preview */
    beginResume(id, owner, preview, ticket, response) {
      if (!isResume(ticket)) throw new Error("A continuation requires a scoped launch ticket.");
      const text = confirmedWorkerText(response);
      return tx(() => {
        const latest = previewResume(id, owner, preview.chat.id);
        if (latest.scope !== preview.scope || latest.updated !== preview.updated) throw new Error("The worker or task changed. Approve again.");
        const { chat } = latest;
        const kind = chat.reportState === "needs-you" ? "answer" : "follow-up";
        const prompt = `Approved project coordinator ${kind} (${ticket}):\n${text}\n\nContinue only the original assigned work in this checkout with its existing access, and report back. Replace or clear a resolved question.`;
        statement("INSERT INTO worker_resumes(ticket,worker,report,coordinator,approver,scope,prompt) VALUES(?,?,?,?,?,?,?)")
          .run(ticket, chat.id, chat.reportId, id, owner, latest.scope, prompt);
        reserveLaunch(chat.id, ticket);
        return true;
      });
    },
    pendingResume(id, owner, ticket, manual = false) {
      const r = row(id);
      const request = resumeRow(id, ticket);
      if (r?.owner === owner && (r.launch === ticket || (manual && r.launch === `interactive-${ticket}`)) &&
          request?.attachment === owner && request.accepted == null && validResume(r, request)) {
        return { id: ticket, prompt: request.prompt };
      }
    },
    acceptResume(id, owner, ticket) {
      statement(`UPDATE worker_resumes SET accepted=? WHERE ticket=? AND worker=? AND attachment=? AND accepted IS NULL
        AND EXISTS(SELECT 1 FROM chats WHERE id=? AND owner=?)`).run(now(), ticket, id, owner, id, owner);
    },
    manualChat(id) {
      return tx(() => {
        const r = row(id);
        if (!r) return;
        if (r.owner && alive(r.pid) && r.launch_at == null) {
          if (r.launch === "quitting") throw new Error("This worker is saving and quitting. Open it again in a moment.");
          if (automated(r.launch)) statement("UPDATE chats SET launch=? WHERE id=?").run(`interactive-${r.launch}`, id);
        }
        return view(r);
      });
    },
    prepareAutoQuit(id, owner, ticket, receipt) {
      return tx(() => {
        const r = row(id);
        if (!automated(ticket) || !r || r.owner !== owner || r.launch !== ticket || r.launch_at != null || r.activity !== "ready" ||
            r.prompt || !r.delegated || project(r.project ?? "")?.coordinator !== r.parent ||
            project(r.project)?.archivedAt !== null || r.report_id !== receipt || !["needs-you", "ready", "done"].includes(r.report)) return false;
        statement("UPDATE chats SET launch='quitting' WHERE id=?").run(id);
        return true;
      });
    },
    brief(id, owner) {
      return statement("SELECT brief FROM chats WHERE id=? AND owner=?").get(id, owner)?.brief ?? null;
    },
    acceptBrief(id, owner, brief) {
      return statement("UPDATE chats SET brief=NULL WHERE id=? AND owner=? AND brief=?").run(id, owner, brief).changes === 1;
    },
  };
}
