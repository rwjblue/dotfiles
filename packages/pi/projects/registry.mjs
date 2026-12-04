import { createHash, randomUUID } from "node:crypto";
import { chmodSync, mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, posix, resolve, win32 } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { createHandoffs, handoffSchema } from "./handoffs.mjs";
import { createWork, workSchema } from "./work.mjs";
import { durableRegistry, durableSchema } from "./durable-registry.mjs";
import { createCompletions, completionSchema } from "./completions.mjs";
import { validateAuthorization } from "./durable-protocol.mjs";

const LEASE_MS = 30_000;
const LAUNCH_MS = 60_000;
const workerLimit = 4;
const APPLICATION_ID = 0x50524431; // PRD1, not the legacy registry.
/** @typedef {{title: string, brief?: string | null}} WorkerBrief */
/** @typedef {{parent: string, key: string, mode: "read-only" | "normal", task?: string | null, cwd?: string, model?: {provider:string, modelId:string}, thinkingLevel?: string, workspace?: {dev:string, ino:string}, authorization?: {mode:"reviewed"|"full", tools:readonly string[], instructions?:string}}} Reservation */
/** @typedef {"needs-you" | "interrupted" | "ready" | "working" | "queued" | "idle" | "done"} State */
/** @typedef {{ id: string, title: string, cwd: string, path: string | null, project: string | null,
 * parent: string | null, task: string | null, mode: string | null, state: State, live: boolean, attached: boolean,
 * block: string | null, note: string | null, updated: number, reportId: string | null,
 * reportState: State | null, reportNote: string | null, unreadHandoffs: number,
 * durable?: boolean, decision?: { state: string, reason: string, id: string } }} Chat */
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
    return path.join(override, "durable-board.sqlite");
  }
  const base = windows ? env.LOCALAPPDATA : env.XDG_STATE_HOME;
  const fallback = windows ? path.join(home, "AppData", "Local") : path.join(home, ".local", "state");
  return path.join(base && path.isAbsolute(base) ? base : fallback, "pi-projects-durable", "durable-board.sqlite");
}

export function livePid(pid) {
  try { process.kill(pid, 0); return true; }
  catch (err) { return err.code !== "ESRCH"; }
}

export function line(text, max = 180) {
  return [...(text ?? "").replace(/[\p{Cc}\p{Cf}\s]+/gu, " ").trim()].slice(0, max).join("");
}

export function openRegistry({ file = defaultFile(), now = Date.now, alive = livePid } = {}) {
  file = resolve(file);
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(file);
  try {
    db.exec("PRAGMA busy_timeout=1500; PRAGMA foreign_keys=ON; BEGIN IMMEDIATE;");
    const format = db.prepare("PRAGMA application_id").get().application_id;
    if (format !== APPLICATION_ID) {
      if (format || db.prepare("SELECT 1 FROM sqlite_schema WHERE name NOT LIKE 'sqlite_%' LIMIT 1").get()) {
        throw new Error("Use a fresh Pi Projects Durable registry; leave the old database intact.");
      }
      db.exec(`PRAGMA application_id=${APPLICATION_ID};`);
    }
    db.exec("COMMIT;");
    chmodSync(file, 0o600);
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
      project TEXT REFERENCES projects(name), parent TEXT, mode TEXT, request TEXT, digest TEXT,
      report TEXT, report_id TEXT, note TEXT, prompt TEXT, activity TEXT NOT NULL DEFAULT 'idle',
      owner TEXT, pid INTEGER, block TEXT, heartbeat INTEGER,
      launch TEXT, launch_at INTEGER, updated INTEGER NOT NULL, UNIQUE(request)
    );
    ${handoffSchema}
    ${workSchema}
    ${completionSchema}
    ${durableSchema}
    `);
  } catch (err) { db.close(); throw err; }
  const statement = (sql) => db.prepare(sql);
  const selectChats = `SELECT chats.*, (SELECT count(*) FROM handoffs
    WHERE recipient=chats.id AND read_at IS NULL) AS unread_handoffs,
    (SELECT tc.task FROM task_chats tc JOIN project_tasks t ON tc.task=t.id
      WHERE tc.chat=chats.id AND t.project=chats.project) AS task,
    d.status AS durable_status, d.question AS durable_question, d.detail AS durable_detail, d.host_pid AS durable_pid,
    (SELECT json_object('state', a.state, 'reason', a.reason, 'id', a.question) FROM durable_reviews a
      WHERE a.worker=chats.id ORDER BY a.rowid DESC LIMIT 1) AS durable_review,
    EXISTS(SELECT 1 FROM durable_reviews a WHERE a.question=d.question AND a.state IN ('reviewing', 'delivering')) AS durable_reviewing
    FROM chats LEFT JOIN durable_workers d ON d.worker=chats.id`;
  const row = (id) => statement(`${selectChats} WHERE chats.id = ?`).get(id);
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
    const offline = r.durable_status === "working" && (!r.durable_pid || !alive(r.durable_pid));
    const state = r.durable_status ? offline ? "interrupted" : r.durable_status === "idle" ? r.report ?? "idle" : r.durable_status
      : r.report === "needs-you" || (live && r.prompt) ? "needs-you"
      : r.activity === "working" ? live ? "working" : "interrupted"
      : unconfirmed || r.activity === "interrupted" ? "interrupted" : r.report ?? r.activity;
    const note = r.durable_status ? offline ? "Worker host is offline. Restart it and recover explicitly." : r.durable_detail ?? r.note
      : r.report === "needs-you" ? r.note : live && r.prompt ? r.prompt
      : unconfirmed ? "Launch not confirmed. Check Rex before reopening."
      : state === "ready" && !r.report ? null : r.note;
    return {
      id: r.id, title: r.title, cwd: r.cwd, path: r.path, project: r.project, parent: r.parent, task: r.task ?? null,
      mode: r.mode, state, live, attached, block: attached ? r.block : null,
      note, unreadHandoffs: r.unread_handoffs,
      ...(r.durable_status ? { durable: true } : {}),
      ...(r.durable_review ? { decision: JSON.parse(r.durable_review) } : {}),
      reportId: (r.durable_reviewing ? null : r.durable_question) ?? r.report_id,
      reportState: r.durable_question && !r.durable_reviewing ? "needs-you" : r.report ?? (r.report_id ? "ready" : null),
      reportNote: r.durable_question && !r.durable_reviewing ? note : r.note, updated: r.updated,
    };
  }

  const work = createWork({ statement, tx, row, project, now, alive, chatState: (r) => view(r).state });
  const completions = createCompletions({ statement, tx, row, project, now, isLive });
  const intentStillOpen = (r) => project(r?.project ?? "")?.archivedAt == null;
  const fresh = (r) => r?.parent && r.request && !r.path && !r.owner && !r.report_id && r.activity === "queued";
  const launchPending = (r) => r?.launch_at != null && now() - r.launch_at < LAUNCH_MS;
  const reserveLaunch = (id, ticket) => statement("UPDATE chats SET launch=?, launch_at=?, updated=MAX(updated+1, ?) WHERE id=?")
    .run(ticket, now(), now(), id);
  function activeCoordinator(id, owner) {
    const r = row(id);
    if (!owner || r?.owner !== owner || !isLive(r) || project(r.project ?? "")?.coordinator !== id) {
      throw new Error("Continue from the attached project coordinator.");
    }
    return r;
  }
  const durable = durableRegistry({ statement, tx, row, project, work, activeCoordinator, now, line });
  /** @param {Reservation} spec @param {readonly WorkerBrief[]} workers @param {string | undefined} owner */
  function reserveWorkers({ parent, key, mode, task = null, cwd, model, thinkingLevel, workspace, authorization }, workers, owner, preview = false) {
    if (authorization !== undefined) {
      validateAuthorization(authorization);
      if (mode !== "normal" || workers.some(({ brief }) => !brief)) throw new Error("Only a writable assignment can carry a review grant.");
    }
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
        const intent = [title, brief, mode, ...(assignment || cwd ? [assignment?.id ?? null, dir] : []), model ?? null, thinkingLevel ?? null, workspace ?? null];
        if (authorization) intent.push(authorization);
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
      if (briefs.some(({ brief }) => brief !== null) && (!owner || !assignment || !model || !workspace)) {
        throw new Error("Delegation requires an attached coordinator, open task, fixed model and checkout.");
      }
      if (slots) {
        const active = statement(`${selectChats} WHERE parent=? AND d.worker IS NOT NULL`)
          .all(parent).map(view).filter(r => ["queued", "working", "needs-you"].includes(r.state)).length;
        if (active + slots > workerLimit) throw new Error(`This dispatch would exceed ${workerLimit} workers in flight. Collect their reports first.`);
      }
      if (preview) return [];
      return plans.map(({ title, brief, digest, request }) => {
        const id = randomUUID();
        statement(`INSERT INTO chats(id, title, cwd, project, parent, request, digest, mode, activity, updated)
          VALUES(?, ?, ?, ?, ?, ?, ?, ?, 'queued', ?)`)
          .run(id, title, dir, root.project, parent, request, digest, mode, now());
        if (assignment) statement("INSERT INTO task_chats VALUES(?,?)").run(id, assignment.id);
        if (brief !== null) durable.reserve(row(id), assignment, brief, model, thinkingLevel, workspace, owner, authorization);
        return { ...view(row(id)), created: true };
      });
    });
  }
  return {
    close: () => db.close(),
    file,
    work,
    durable,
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
        if (existing?.durable_status) return false;
        if (launch && (!existing || existing.launch !== launch || !launchPending(existing) || !intentStillOpen(existing) ||
            (existing.path != null && existing.path !== path))) return false;
        if (!launch && launchPending(existing)) return false;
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
        return true;
      });
    },
    attachWorker(id, owner, pid, block, launch) {
      return tx(() => {
        const r = row(id);
        if (!r?.durable_status || !launch || !launchPending(r) || r.launch !== launch || !intentStillOpen(r) ||
            (r.owner && alive(r.pid))) return false;
        return statement(`UPDATE chats SET owner=?,pid=?,block=?,heartbeat=?,launch=NULL,launch_at=NULL WHERE id=?`)
          .run(owner, pid, block ?? null, now(), id).changes === 1;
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
            (other.durable_status && ["working", "needs-you", "queued"].includes(view(other).state)) ||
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
        if (row(id)?.durable_status) throw new Error("Durable worker scope is fixed.");
        statement("UPDATE chats SET project=NULL, parent=NULL, report=NULL, report_id=NULL, note=NULL, updated=MAX(updated+1, ?) WHERE id=?")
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
        if (!r || !intentStillOpen(r) || (r.owner && alive(r.pid)) || launchPending(r) ||
            (!r.durable_status && launch?.startsWith("manual-new.") && !fresh(r))) return false;
        reserveLaunch(id, launch);
        return true;
      });
    },
    cancelOpen(id, launch) {
      statement("UPDATE chats SET launch=NULL, launch_at=NULL WHERE id=? AND launch=? AND launch_at IS NOT NULL").run(id, launch);
    },
  };
}
