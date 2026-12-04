import { randomUUID } from "node:crypto";
import { existsSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { mkdirSync } from "node:fs";
import { getAgentDir, SessionManager, type ExtensionAPI, type ExtensionCommandContext, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import { defaultFile, line, openRegistry, projectSlug } from "./registry.mjs";
import { serveDashboard } from "./dashboard-server.mjs";
import { openLibrarySplit, showProjectLibrary } from "./library.mjs";
import { openChat, parkChat } from "./rex.mjs";
import { adoptCoordinator, createProjectHome, exposeBlock, focusProjectChat } from "./rex-home.mjs";
import { coordinatorPlaybook, managementTools, registerCoordinator, workerPlaybook } from "./coordinator.ts";
import { browseProjects, type ProjectView } from "./project-screen.ts";
import { confirmedWorkerText, projectSnapshot } from "./work.mjs";
import { pendingReports } from "./inbox.mjs";
import { handoffHeader, reportHeader, visibleHandoffs } from "./inbox-view.mjs";
import { confirmDispatch } from "./dispatch-ui.ts";
import { terminalText } from "./tui-parts.ts";
import { browseHandoffs, confirmHandoff, type HandoffView } from "./handoffs-ui.ts";
import { handoffLimit, type HandoffRequest } from "./handoffs.mjs";
import { chatTranscript, resumePath, savedTranscript } from "./resume.mjs";
import { createCompletionReview } from "./completion-review.ts";
import type { CompletionCandidate } from "./completions.mjs";

type Registry = ReturnType<typeof openRegistry>;
type Chat = NonNullable<ReturnType<Registry["get"]>>;

const extension = fileURLToPath(import.meta.url);
const inboxType = "pi-project-inbox";
const modelTools = [...managementTools, "project_report", "project_handoff"];
const help = "/project new <slug> · create|join <slug> · close · reopen <slug> · library [slug]\n" +
  "/project coordinator [slug] · worker <title> · park · leave · split [all]\n" +
  "/project task <outcome> · accept|supersede <entry-id> · needs|done <note> · clear · start\n" +
  "/project send <project> <message> · inbox · reply <id> <message> · notifications on|off\n" +
  "/project continue <worker-id> (from the coordinator in Rex)";

export default function projects(pi: ExtensionAPI) {
  const owner = randomUUID();
  let db: Registry | undefined;
  let id: string;
  let timer: ReturnType<typeof setInterval> | undefined;
  let answers: ReturnType<typeof setInterval> | undefined;
  let turnFailed = false;
  let completionTurn: { candidate?: CompletionCandidate; completed: boolean; receipt?: string } | undefined;
  let oneShot: string | undefined;
  let resumeTicket: string | undefined;
  let quitTimer: ReturnType<typeof setTimeout> | undefined;
  let unlistenInput: (() => void) | undefined;
  let uiPrompt = false;
  let projectCommands = 0;
  let briefSent = false;
  let triedAnswer: { id: string; prompt: string; resumed?: boolean } | undefined;
  let closeBoard: (() => void) | undefined;
  let browsing = false;
  let composingHandoff = false;
  let lastBoard: { chat: string; view: ProjectView; archived: boolean } | undefined;
  let dashboard: Promise<Awaited<ReturnType<typeof serveDashboard>>> | undefined;

  pi.registerMessageRenderer(inboxType, (message, { outputPad }) => {
    const text = visibleHandoffs(message.content, (message.details as { handoffs?: string[] } | undefined)?.handoffs);
    return text ? new Text(terminalText(text), outputPad, 0) : { render: () => [], invalidate() {} };
  });

  const receipts = (ctx: ExtensionContext) => ctx.sessionManager.getBranch().flatMap((entry) =>
    entry.type === "custom_message" && entry.customType === inboxType
      ? [entry.details as { reports?: string[]; handoffs?: string[] } | undefined] : []);
  const completionReview = createCompletionReview({
    busy: () => uiPrompt || browsing || composingHandoff || projectCommands > 0,
    claim: () => db?.completions?.claim(id, owner),
    current: (completion, ctx) => db?.completions?.current(id, owner, completion) === true &&
      !receipts(ctx).some((r) => r?.reports?.includes(completion.receipt)),
  });

  function status(ctx: ExtensionContext) {
    if (ctx.mode !== "tui" || !db) return;
    const self = db.get(id);
    const active = new Set(db.work.projects().filter((project) => project.archivedAt == null).map((project) => project.name));
    const rows = db.list(self?.project ?? undefined).filter((row) => row.project && active.has(row.project));
    const attention = rows.filter((r) => r.state === "needs-you" || r.state === "interrupted").length;
    const ready = rows.filter((r) => r.state === "ready").length;
    const handoffs = self?.unreadHandoffs ? ` · ${self.unreadHandoffs} new handoffs` : "";
    ctx.ui.setStatus("projects", `${self?.project ?? "Projects"} · ${attention} attention · ${ready} ready${handoffs} · /projects`);
  }

  function expose(ctx: ExtensionContext) {
    const self = db?.get(id);
    const active = pi.getActiveTools().filter((tool) =>
      self?.mode === "read-only" ? tool === "read" : !modelTools.includes(tool));
    const project = self?.project ? db?.project(self.project) : undefined;
    if (project?.archivedAt == null && (self?.project || self?.mode === "read-only")) active.push("project_report");
    if (ctx.mode === "tui" && self && self.mode !== "read-only") active.push("project_handoff");
    if (project?.archivedAt == null && self && project?.coordinator === self.id) {
      active.push("project_overview", "project_task", "project_library", "project_wait");
      if (ctx.mode === "tui") {
        active.push("project_answer");
        if (process.env.REX_BLOCK) active.push("project_delegate", "project_delegate_batch");
      }
    }
    pi.setActiveTools(active);
    if (answers) clearInterval(answers);
    answers = undefined;
    if (self?.parent && ctx.mode === "tui" && project?.archivedAt == null) {
      answers = setInterval(() => {
        try { sendAnswer(ctx); }
        catch (err) { ctx.ui.notify(line(String(err), 350), "warning"); }
      }, 1000);
      answers.unref();
    }
  }

  function transcriptHas(prompt: string, ctx: ExtensionContext) {
    return ctx.sessionManager.getEntries().some((entry) => {
      if (entry.type !== "message" || entry.message.role !== "user") return false;
      const content = entry.message.content;
      return typeof content === "string" ? content === prompt
        : content.length === 1 && content[0].type === "text" && content[0].text === prompt;
    });
  }

  function pendingBrief(ctx: ExtensionContext) {
    const brief = db?.brief(id, owner);
    if (typeof brief !== "string") return undefined;
    // A rejected prompt (e.g. no model) never reaches the transcript.
    if (!transcriptHas(brief, ctx)) return brief;
    db?.acceptBrief(id, owner, brief);
  }

  function canPrompt(ctx: ExtensionContext) {
    return Boolean(ctx.model && ctx.modelRegistry.hasConfiguredAuth(ctx.model));
  }

  function startBrief(brief: string, ctx: ExtensionContext) {
    if (briefSent) throw new Error("This worker already tried to start the brief. Check the chat, then reopen it to retry.");
    if (!canPrompt(ctx)) throw new Error("Select a model with credentials, then use /project start to send the saved brief.");
    briefSent = true;
    pi.sendUserMessage(brief);
  }

  function sendAnswer(ctx: ExtensionContext, retry = false) {
    if (uiPrompt || browsing || composingHandoff || !ctx.isIdle() || ctx.hasPendingMessages() ||
        (ctx.mode === "tui" && ctx.ui.getEditorText().trim() && !retry)) return false;
    const answer = db?.work.pendingAnswer(id, owner, retry);
    if (!answer) return false;
    if (transcriptHas(answer.prompt, ctx)) {
      db?.work.acceptAnswer(id, owner, answer.id);
      return false;
    }
    if (triedAnswer?.id === answer.id && !retry) return false;
    if (!canPrompt(ctx)) {
      if (retry) throw new Error("Select a model with credentials to send the saved answer.");
      return false;
    }
    triedAnswer = answer;
    pi.sendUserMessage(answer.prompt);
    return true;
  }

  function startResume(ctx: ExtensionContext, manual = false) {
    const answer = resumeTicket && db?.pendingResume(id, owner, resumeTicket, manual);
    if (!answer) throw new Error("The approved continuation is no longer current. Check the worker and task; nothing was sent.");
    if (transcriptHas(answer.prompt, ctx)) {
      db?.acceptResume(id, owner, answer.id);
      return;
    }
    if (triedAnswer?.id === answer.id) throw new Error("This continuation already attempted delivery. Check the transcript; it will not be replayed.");
    if (!canPrompt(ctx)) throw new Error("Continuation saved, not sent. Open this worker, select a model with credentials and use /project start in this attachment.");
    triedAnswer = { ...answer, resumed: true };
    pi.sendUserMessage(answer.prompt);
  }

  function keepOpen() {
    oneShot = undefined;
    if (quitTimer) clearTimeout(quitTimer);
    quitTimer = undefined;
  }

  pi.on("session_start", (_event, ctx) => {
    const path = ctx.sessionManager.getSessionFile();
    id = ctx.sessionManager.getSessionId();
    const [launchId, requested] = (process.env.PI_PROJECTS_LAUNCH ?? "").split(":");
    if (launchId && (!path || launchId !== id || !requested)) {
      ctx.ui.notify("Projects: Pi did not load the expected saved chat. Nothing was attached.", "error");
      ctx.shutdown();
      return;
    }
    if (!path) return; // --no-session
    db = openRegistry();
    if (!db.claim({ id, owner, path, cwd: ctx.cwd, pid: process.pid,
      title: ctx.sessionManager.getSessionName() || basename(ctx.cwd),
      block: ctx.mode === "tui" ? process.env.REX_BLOCK : undefined, launch: requested })) {
      db.close();
      db = undefined;
      // Ordinary duplicate sessions remain Pi's responsibility. A worker
      // admitted by this extension must not start without its launch claim.
      ctx.ui.notify("Projects: another attachment owns this chat; tracking disabled.", "warning");
      if (requested) ctx.shutdown();
      return;
    }
    expose(ctx);
    status(ctx);
    timer = setInterval(() => {
      try { db?.heartbeat(id, owner); status(ctx); }
      catch (err) { ctx.ui.setStatus("projects", `Projects offline: ${line(String(err))}`); }
      void completionReview.poll(ctx);
    }, 5_000);
    timer.unref();

    if (requested) delete process.env.PI_PROJECTS_LAUNCH; // /reload reattaches, it does not launch again.
    if (requested && /^(dispatch|resume)-/.test(requested)) {
      oneShot = requested;
      if (ctx.mode === "tui") unlistenInput = ctx.ui.onTerminalInput(keepOpen);
      try {
        if (requested.startsWith("resume-")) {
          resumeTicket = requested;
          startResume(ctx);
        } else {
          const brief = pendingBrief(ctx);
          if (brief) startBrief(brief, ctx);
        }
      } catch (err) {
        keepOpen();
        if (resumeTicket) db.prompt(id, owner, line(String(err), 350));
        ctx.ui.notify(line(String(err), 350), "warning");
      }
    }
  });

  pi.on("session_shutdown", (event) => {
    completionReview.cancel();
    completionTurn = undefined;
    keepOpen();
    unlistenInput?.();
    closeBoard?.();
    if (timer) clearInterval(timer);
    if (answers) clearInterval(answers);
    void dashboard?.then((server) => server.close()).catch(() => {});
    dashboard = undefined;
    if (!db) return;
    try { db.release(id, owner, { keepCompletions: event.reason === "reload" }); }
    finally { db.close(); db = undefined; }
  });
  pi.on("session_info_changed", (event, ctx) => {
    db?.rename(id, owner, event.name || basename(ctx.cwd));
  });
  pi.on("input", (event) => { if (event.source !== "extension") keepOpen(); });
  pi.on("user_bash", keepOpen);
  pi.on("before_agent_start", (event, ctx) => {
    if (quitTimer) keepOpen();
    turnFailed = false;
    completionTurn = { completed: false };
    db?.activity(id, owner, "working");
    status(ctx);
    const self = db?.get(id);
    if (!db || !self) return;
    const project = self.project ? db.project(self.project) : undefined;
    if (project?.archivedAt != null) return;
    const coordinator = project?.coordinator === id;
    if (self.project) {
      event.systemPromptOptions.sections["pi-project"] = coordinator ? coordinatorPlaybook : workerPlaybook;
    }
    if (event.messageType !== "user") return;
    const seen = receipts(ctx);
    const reports = coordinator && self.project
      ? pendingReports(db.list(self.project), id, seen.flatMap((r) => r?.reports ?? [])) : [];
    const handoffs = db.handoffs.pending(id, owner, seen.flatMap((r) => r?.handoffs ?? []))
      .map(({ id, senderTitle, senderProject, note, replyTo }) => ({ id, from: senderTitle, project: senderProject, note, replyTo }));
    const content = [
      ...(reports.length ? [reportHeader + JSON.stringify(reports, null, 2)] : []),
      ...(handoffs.length ? [handoffHeader + JSON.stringify(handoffs, null, 2)] : []),
    ];
    if (content.length) return { message: {
      customType: inboxType,
      content: content.join("\n\n"),
      details: { reports: reports.map((r) => r.report), handoffs: handoffs.map((h) => h.id) },
      display: handoffs.length > 0,
    } };
  });
  pi.on("agent_start", () => {
    if (completionTurn) completionTurn = { completed: false };
  });
  pi.on("message_start", ({ message }) => {
    if (completionTurn && (message.role === "user" || message.role === "custom")) {
      completionTurn.receipt = undefined;
      completionTurn.candidate = undefined;
    }
  });
  pi.on("tool_execution_end", (event) => {
    // Errors or more work after the report require a new final handback.
    // Earlier errors do not prevent a subsequent explicit handback.
    if (!completionTurn) return;
    if (event.isError || event.toolName !== "project_report") completionTurn.receipt = undefined;
    if (event.isError) completionTurn.candidate = undefined;
  });
  pi.on("agent_before_settle", (event) => {
    turnFailed = event.outcome !== "completed";
    if (completionTurn) completionTurn.completed = !turnFailed;
  });
  pi.on("agent_settled", (event, ctx) => {
    const turn = completionTurn;
    completionTurn = undefined;
    pendingBrief(ctx);
    if (triedAnswer && transcriptHas(triedAnswer.prompt, ctx)) {
      if (triedAnswer.resumed) db?.acceptResume(id, owner, triedAnswer.id);
      else db?.work.acceptAnswer(id, owner, triedAnswer.id);
    }
    db?.activity(id, owner, event.aborted || turnFailed ? "interrupted" : "ready");
    if (!event.aborted && turn?.completed && turn.candidate) {
      try { db?.completions?.publish(id, owner, turn.candidate); }
      catch { keepOpen(); /* The report is saved; don't quit on notification storage failure. */ }
    }
    status(ctx);
    if (event.aborted || !turn?.completed) { keepOpen(); return; }
    const { receipt } = turn;
    const ticket = oneShot;
    if (!ticket || !receipt) { keepOpen(); return; }
    // Let all settled handlers and already queued input run before requesting
    // irreversible Pi shutdown. Board Enter arbitrates with this via SQLite.
    quitTimer = setTimeout(() => {
      quitTimer = undefined;
      if (oneShot !== ticket || !ctx.isIdle() || ctx.hasPendingMessages() || uiPrompt || browsing || projectCommands ||
          (ctx.mode === "tui" && ctx.ui.getEditorText().trim())) { keepOpen(); return; }
      keepOpen(); // One shutdown decision for this automated run, never a standing lease.
      const committed = ctx.sessionManager.getBranch().some((entry) => entry.type === "message" &&
        entry.message.role === "toolResult" && entry.message.toolName === "project_report" && !entry.message.isError &&
        (entry.message.details as { receipt?: string } | undefined)?.receipt === receipt);
      if (!committed) return;
      try {
        chatTranscript({ id, path: ctx.sessionManager.getSessionFile() });
        if (db?.prepareAutoQuit(id, owner, ticket, receipt)) ctx.shutdown();
      } catch (err) { ctx.ui.notify(line(String(err), 350), "warning"); }
    }, 750);
    quitTimer.unref();
  });
  pi.on("ui_prompt_start", (event) => {
    keepOpen();
    uiPrompt = true;
    if (!browsing || event.kind !== "custom") db?.prompt(id, owner, event.title || "Pi is waiting for input");
  });
  pi.on("ui_prompt_end", () => { uiPrompt = false; db?.prompt(id, owner, null); });

  const rex = async (args: string[]) => {
    const result = await pi.exec("rex", ["--autostart=false", "--timeout", "4s", ...args], { timeout: 5000 });
    if (result.code !== 0) throw new Error(line(result.stderr || `Rex failed (${result.code})`));
    return args.includes("--json") || args[0] === "api" ? JSON.parse(result.stdout) : {};
  };

  function launch(row: Chat, ctx: ExtensionContext, options: {
    targetSession?: string; hidden?: boolean; label?: string; fresh?: boolean; launch?: string; begin?: Registry["beginOpen"];
  } = {}, store = requireStore()) {
    return openChat({ exec: rex, chat: row, anchor: process.env.REX_BLOCK,
      extension, node: process.execPath, cli: resolve(process.argv[1]), agentDir: getAgentDir(),
      registryDir: dirname(resolve(defaultFile())), sessionDir: ctx.sessionManager.getSessionDir(),
      begin: store.beginOpen, get: store.get, launch: `${options.fresh ? "manual-new." : ""}${randomUUID()}`, focus: false, ...options });
  }

  async function continueWorker(worker: string, response: string | undefined, ctx: ExtensionContext, question?: string, signal?: AbortSignal) {
    if (ctx.mode !== "tui" || !process.env.REX_BLOCK) throw new Error("Open this project's coordinator in Rex to continue a closed worker.");
    if (signal?.aborted) return "Continuation cancelled.";
    const store = requireStore();
    const coordinator = id;
    const preview = store.previewResume(coordinator, owner, worker, question);
    const { chat, task } = preview;
    const draft = response ?? await ctx.ui.editor(`Continue ${chat.title} on ${task.title} (within original scope)`);
    if (!draft?.trim() || signal?.aborted || db !== store) return "Continuation cancelled.";
    const text = confirmedWorkerText(draft);
    const access = chat.mode === "read-only" ? "read-only" : "writable, not sandboxed";
    const approved = await confirmHandoff(ctx, { label: chat.title, action: `Resume same worker (${access})`,
      note: `Worker: ${chat.id}\nTask: ${task.id} — ${task.title}\nOutcome: ${task.outcome}\nCheckout: ${chat.cwd}\n\n` +
        `${chat.reportState === "needs-you" ? "Question" : "Report"}: ${chat.reportNote}\n\n` +
        `Send this exact response within the worker's original scope:\n${text}` }, signal, (close) => { closeBoard = close; });
    if (approved !== true || signal?.aborted || db !== store) return "Continuation cancelled.";
    const { session } = await ensureHome(chat.project!, ctx, store);
    if (signal?.aborted || db !== store) return "Continuation cancelled.";
    const ticket = `resume-${randomUUID()}`;
    const cancel = () => { try { if (db === store) store.cancelOpen(worker, ticket); } catch { /* Ticket still expires. */ } };
    signal?.addEventListener("abort", cancel, { once: true });
    try {
      await launch(chat, ctx, { targetSession: session, hidden: true, label: line(chat.title, 128), launch: ticket,
        begin: () => !signal?.aborted && db === store && store.beginResume(coordinator, owner, preview, ticket, text) }, store);
      return "Opened the same worker for its approved continuation. Check /projects for delivery or recovery; no other worker was started.";
    } finally { signal?.removeEventListener("abort", cancel); }
  }

  function coordinatorOf(slug: string, store = requireStore()) {
    const project = store.project(slug);
    const coordinator = project && store.get(project.coordinator);
    if (!coordinator) throw new Error(`No project named ${slug}.`);
    if (project.archivedAt != null) throw new Error(`This project is archived. Use /project reopen ${slug}.`);
    return coordinator;
  }

  async function withLayout<T>(chat: string, operation: () => Promise<T>, { work } = requireStore()) {
    const key = work.takeLayout(chat, process.pid);
    try { return await operation(); }
    finally { work.releaseLayout(chat, key); }
  }

  function ensureHome(slug: string, ctx: ExtensionContext, store = requireStore()) {
    return withLayout(coordinatorOf(slug, store).id, () => restoreHome(slug, ctx, store), store);
  }

  async function restoreHome(slug: string, ctx: ExtensionContext, store: Registry) {
    const coordinator = coordinatorOf(slug, store);
    if (coordinator.attached && !coordinator.block) throw new Error("The coordinator is already open outside Rex.");
    if (!coordinator.attached) chatTranscript(coordinator);
    let home = store.work.home(slug);
    if (home.session) {
      const { sessions } = await rex(["ls", "--json"]);
      if (!Array.isArray(sessions)) throw new Error("Rex did not return a session list.");
      if (!sessions.some((session) => session.session_id === home.session)) {
        store.work.forgetHome(slug, home.key, home.session);
        home = store.work.home(slug);
      }
    }
    const remember = (session: string) => store.work.rememberHome(slug, home.key, session);
    let block = coordinator.block;
    if (!coordinator.attached) {
      if (!home.session) {
        remember(await createProjectHome({ exec: rex, name: slug, key: home.key }));
        home = store.work.home(slug);
      }
      await launch(coordinator, ctx, { targetSession: home.session ?? undefined, label: "Coordinator" }, store);
      block = store.get(coordinator.id)?.block ?? null;
    }
    if (!block) throw new Error("The coordinator has no Rex pane.");
    const session = await adoptCoordinator({ exec: rex, name: slug, block, sessionId: home.session, remember, key: home.key });
    return { session, block };
  }

  async function goHome(slug: string, ctx: ExtensionCommandContext, store = requireStore()): Promise<boolean> {
    const coordinator = coordinatorOf(slug, store);
    const anchor = ctx.mode === "tui" ? process.env.REX_BLOCK : undefined;
    if (!anchor) return switchChat(coordinator, ctx, store);
    const before = await rex(["block", "inspect", "-s", anchor, "--json", "--", anchor]);
    const { block } = await ensureHome(slug, ctx, store);
    ctx.ui.notify(await focusProjectChat({ exec: rex, block, anchor, fromSession: before.session_id }), "info");
    return true;
  }

  async function jumpTo(row: Chat, ctx: ExtensionCommandContext, fresh = false): Promise<boolean> {
    if (row.project && coordinatorOf(row.project).id === row.id) return goHome(row.project, ctx);
    const anchor = process.env.REX_BLOCK;
    if (anchor) {
      const block = await withLayout(row.id, async () => {
        const latest = requireStore().manualChat(row.id);
        if (!latest) throw new Error("The chat is no longer registered.");
        if (latest.attached && !latest.block) throw new Error("This chat is already open outside Rex.");
        const label = line(latest.title, 128);
        const targetSession = latest.project ? (await ensureHome(latest.project, ctx)).session : undefined;
        if (!latest.attached) await launch(latest, ctx, { targetSession, label, fresh });
        const block = requireStore().get(latest.id)?.block;
        if (!block) throw new Error("The chat did not attach in Rex.");
        await exposeBlock({ exec: rex, block, label, key: latest.id, targetSession });
        return block;
      });
      ctx.ui.notify(await focusProjectChat({ exec: rex, block, anchor }), "info");
      return true;
    }
    return switchChat(row, ctx, requireStore());
  }

  async function switchChat(row: Chat, ctx: ExtensionCommandContext, store: Registry) {
    const current = ctx.sessionManager.getSessionId();
    if (db && row.id === id) return true;
    // Inspect the actual source ID even when a failed claim left it untracked.
    if (store.get(current)?.mode === "read-only") throw new Error("Open another Pi terminal rather than switching out of a read-only worker.");
    const path = resumePath({ chat: row, idle: ctx.isIdle() && !ctx.hasPendingMessages() });
    chatTranscript(row);

    // A separate connection survives Pi's session_shutdown. Reserve the same
    // launch claim as in Rex, so racing recovery attempts cannot both switch.
    if (process.env.PI_PROJECTS_LAUNCH) throw new Error("A Projects launch is already pending in this terminal.");
    const lease = openRegistry();
    const ticket = randomUUID();
    const request = `${row.id}:${ticket}`;
    try {
      if (!lease.cancelOpen) throw new Error("Pi kept an older Projects registry. Quit Pi and rerun the coordinator shortcut from the shell.");
      if (!lease.beginOpen(row.id, ticket)) {
        throw new Error("This chat is already open, has a launch pending, or is no longer active. Check /projects before retrying.");
      }
      process.env.PI_PROJECTS_LAUNCH = request;
      const switched = await ctx.switchSession(path, {
        withSession: async (next) => {
          if (process.env.PI_PROJECTS_LAUNCH === request) {
            next.ui.notify("Projects: the saved chat did not attach. Check the project before retrying.", "error");
            next.shutdown();
            return;
          }
          next.ui.notify("Resumed from Projects.", "info");
        },
      });
      return !switched.cancelled;
    } finally {
      if (process.env.PI_PROJECTS_LAUNCH === request) delete process.env.PI_PROJECTS_LAUNCH;
      // Unlike Rex, a cancelled/failed switch has no late child to admit.
      try { lease.cancelOpen?.(row.id, ticket); }
      finally { lease.close(); }
    }
  }

  async function createFreshProject(name: string, ctx: ExtensionCommandContext) {
    const store = requireStore();
    if (store.get(id)?.mode === "read-only") throw new Error("Create a project from a normal Pi terminal.");
    if (!ctx.isIdle()) throw new Error("Wait for this chat to finish its current turn.");
    projectSlug(name);
    if (store.project(name)) throw new Error("That project already exists. Open or reopen it instead.");
    // Pi defers creating a session file until it has a conversation. Write a
    // real, named empty session and open it normally; don't fake a user message
    // or write under the live SessionManager (which would later create its file).
    const session = SessionManager.create(ctx.cwd, ctx.sessionManager.getSessionDir());
    session.appendSessionInfo(name);
    const path = session.getSessionFile();
    if (!path) throw new Error("Pi could not allocate a saved session.");
    // Pi may defer creating the directory until it writes a session.
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, [session.getHeader(), ...session.getEntries()].map((entry) => JSON.stringify(entry)).join("\n") + "\n",
      { flag: "wx", mode: 0o600 });
    try { store.createProject(name, { id: session.getSessionId(), path, cwd: ctx.cwd, title: name }); }
    catch (err) { rmSync(path); throw err; }
    try {
      if (!(await goHome(name, ctx))) ctx.ui.notify(`Project saved. Run /project coordinator ${name} to open it.`, "info");
    } catch (err) {
      throw new Error(`Project saved. Run /project coordinator ${name} to open it. ${String(err)}`);
    }
  }

  async function showLibrary(project: string | undefined, ctx: ExtensionCommandContext) {
    const store = requireStore();
    if (project && !store.project(project)) throw new Error(`No project named ${project}.`);
    const anchor = process.env.REX_BLOCK;
    await showProjectLibrary({ anchor, project, exec: rex, active: () => db === store,
      openSplit: () => openLibrarySplit({ exec: rex, anchor, file: realpathSync(defaultFile()), project }),
      dashboard: () => dashboard ??= serveDashboard(store).catch((err) => { dashboard = undefined; throw err; }),
      notify: (message: string, type: "info" | "warning") => ctx.ui.notify(message, type),
    });
  }

  function closeProject(ctx: ExtensionCommandContext) {
    if (!ctx.isIdle() || ctx.hasPendingMessages()) throw new Error("Wait for the coordinator to finish before closing.");
    const name = requireStore().closeProject(id, owner);
    completionReview.cancel();
    ctx.ui.notify(`Archived ${name}. View it with /projects ${name} or reactivate with /project reopen ${name}.`, "info");
    ctx.shutdown();
  }

  async function setNotifications(value: string, ctx: ExtensionCommandContext) {
    if (value !== "on" && value !== "off") throw new Error("Use /project notifications on|off.");
    if (ctx.mode !== "tui") throw new Error("Change notifications in the coordinator's Pi terminal.");
    const store = requireStore();
    // Pi can reload this command while retaining an older native registry.mjs.
    const completions = store.completions;
    if (!completions) throw new Error("Pi kept an older Projects registry. Quit Pi and resume this chat to finish the upgrade.");
    const enabled = completions.setting(id, owner);
    if (value === "on" && !enabled) {
      const approved = await ctx.ui.confirm("Enable project completion reviews?",
        "Future worker handbacks and their task outcomes can be sent to this coordinator's selected model while idle. " +
        "Reviews cannot run tools or start a chat turn.");
      if (approved !== true || db !== store) return;
    }
    completions.set(id, owner, value === "on");
    if (value === "off") completionReview.cancel();
    ctx.ui.notify(`Project completion reviews ${value === "on" ? "enabled" : "disabled"}.`, "info");
  }

  async function launchWorker(title: string, ctx: ExtensionCommandContext, task?: string) {
    if (!process.env.REX_BLOCK) throw new Error("Open a second Pi terminal and use /project join <slug> without Rex.");
    const store = requireStore();
    const worker = store.reserve({ parent: id, key: randomUUID(), title, mode: "normal", task });
    try { await jumpTo(worker, ctx, worker.created); }
    catch (err) { store.failReservation(worker.id); throw err; }
  }

  async function parkWorker(worker: Chat | undefined, ctx: ExtensionContext) {
    if (!worker?.block || !worker.project || !worker.parent || !process.env.REX_BLOCK) throw new Error("Select a live Rex worker.");
    return withLayout(worker.id, async () => {
      const { block: coordinator } = await ensureHome(worker.project!, ctx);
      const latest = requireStore().get(worker.id);
      if (!latest?.block || latest.project !== worker.project || latest.parent !== worker.parent) throw new Error("The worker changed. Open the board again.");
      return parkChat({ exec: rex, block: latest.block, coordinator });
    });
  }

  function requireStore() {
    if (!db) throw new Error("This session is not tracked. Use a saved Pi session with one active attachment.");
    return db;
  }

  function result(text: string) {
    return { content: [{ type: "text" as const, text }], details: {} };
  }

  type Address = Omit<HandoffRequest, "sender" | "owner" | "key">;
  function sendHandoff(ctx: ExtensionContext, address: Address) {
    savedTranscript(ctx.sessionManager.getSessionFile());
    const sent = requireStore().handoffs.send({ ...address, sender: id, owner });
    return `Handoff ${sent.id.slice(0, 8)} sent to ${sent.recipientProject ?? sent.recipientTitle}. No chat was prompted.`;
  }

  async function browse<T>(open: () => Promise<T>) {
    browsing = true;
    try { return await open(); }
    finally { browsing = false; closeBoard = undefined; }
  }

  async function showHandoffs(ctx: ExtensionCommandContext, fromBoard = false) {
    if (ctx.mode !== "tui") throw new Error("Open this chat in Pi to read its handoff inbox.");
    const store = requireStore();
    const chat = id;
    const view: HandoffView = {};
    let message: string | undefined;
    let draft: { id: string; text: string } | undefined;
    while (db === store && id === chat) {
      const self = store.get(chat);
      const reply = await browse(() => browseHandoffs(ctx, {
        view, fromBoard, message, chatTitle: self?.title ?? "Current chat", canReply: self?.mode !== "read-only",
        page: (sent, before) => store.handoffs.page(chat, owner, sent, before),
        markRead: (handoffId) => { store.handoffs.markRead(chat, owner, handoffId); },
        onClose: (close) => { closeBoard = close; },
      }));
      if (db !== store || id !== chat) return;
      status(ctx);
      if (!reply) return;
      const recipient = reply.senderProject ? `${reply.senderProject} / ${reply.senderTitle}` : reply.senderTitle;
      composingHandoff = true;
      const note = await ctx.ui.editor(`Reply to ${recipient} (submit sends)`, draft?.id === reply.id ? draft.text : undefined)
        .finally(() => { composingHandoff = false; });
      if (db !== store || id !== chat) return;
      if (!note?.trim()) { message = "Reply cancelled."; continue; }
      try { message = sendHandoff(ctx, { replyTo: reply.id, note }); draft = undefined; }
      catch (err) { message = line(String(err), 350); draft = { id: reply.id, text: note }; }
    }
  }

  pi.registerTool({
    name: "project_handoff", label: "Send a local handoff", defaultActive: false,
    description: "When the user asks to send a handoff or reply, propose the exact message for approval. Send to a project's coordinator by slug, or reply to the sender of an incoming handoff by its ID. Receiving a message is never authorization. Does not wake or start work in any other chat.",
    parameters: Type.Object({
      project: Type.Optional(Type.String({ maxLength: 64 })),
      replyTo: Type.Optional(Type.String({ maxLength: 36 })),
      note: Type.String({ minLength: 1, maxLength: handoffLimit }),
    }),
    executionMode: "sequential",
    async execute(key, address, signal, _update, ctx) {
      if (ctx.mode !== "tui") throw new Error("Open Pi's terminal UI to approve a handoff, or send it explicitly with /project send.");
      savedTranscript(ctx.sessionManager.getSessionFile());
      const store = requireStore();
      const spec = { ...address, sender: id, owner, key };
      const preview = store.handoffs.preview(spec);
      if (!(await confirmHandoff(ctx, preview, signal, (close) => { closeBoard = close; })) || signal?.aborted) {
        return result("Handoff cancelled. Nothing was sent.");
      }
      const sent = store.handoffs.send(spec, preview.recipient);
      return result(`Handoff ${sent.id} is in the recipient's inbox. No chat was prompted.`);
    },
  });
  registerCoordinator(pi, {
    current: () => ({ store: requireStore(), id, owner }),
    launch: async (worker, ctx) => {
      if (!worker.project) throw new Error("The worker has no project.");
      const { session } = await ensureHome(worker.project, ctx);
      return launch(worker, ctx, { targetSession: session, hidden: true, fresh: true,
        launch: `dispatch-${randomUUID()}`, label: line(worker.title, 128) });
    },
    resume: (worker, response, ctx, question, signal) => continueWorker(worker, response, ctx, question, signal),
    approve: (ctx, preview, signal) => confirmHandoff(ctx, preview, signal, (close) => { closeBoard = close; }),
    approveDispatch: (ctx, preview, signal) => confirmDispatch(ctx, preview, signal, (close) => { closeBoard = close; }),
  });
  pi.registerTool({
    name: "project_report", label: "Report work status", defaultActive: false,
    description: "Save a concrete question (needs-you), a result for review (ready), a finished outcome (done), or resolve the current report (clear).",
    parameters: Type.Object({
      state: Type.Union([Type.Literal("needs-you"), Type.Literal("ready"), Type.Literal("done"), Type.Literal("clear")]),
      note: Type.Optional(Type.String({ maxLength: 1500 })),
    }),
    async execute(_key, { state, note }, signal, _update, ctx) {
      if (signal?.aborted) throw new Error("Report cancelled.");
      let receipt: string | undefined;
      const candidate = requireStore().report(id, owner, state === "clear" ? null : state, note,
        { handback: Boolean(completionTurn), priorHandback: completionTurn?.candidate,
          savedReport: (reportId) => { receipt = reportId ?? undefined; } });
      if (completionTurn) Object.assign(completionTurn, { candidate, receipt });
      status(ctx);
      return { ...result("Saved to Projects; no other chat was prompted."), details: { receipt } };
    },
  });

  pi.registerCommand("project", {
    description: "Start, reopen, or close a project; open its library, coordinator, or workers",
    getArgumentCompletions(prefix) {
      const actions = ["new", "create", "join", "close", "reopen", "library", "coordinator", "worker",
        "park", "leave", "split", "task", "accept", "supersede", "needs", "done", "clear", "start", "continue", "send", "inbox", "reply", "notifications"];
      if (prefix.startsWith("notifications ")) return ["notifications on", "notifications off"]
        .filter((action) => action.startsWith(prefix)).map((action) => ({ value: action, label: action }));
      const [, action, name] = /^(join|reopen|library|coordinator)\s+([^\s]*)$/.exec(prefix) ?? [];
      if (action) return db?.work.projects()
        .filter((project) => project.name.startsWith(name) && (action === "library" ||
          (action === "reopen") === (project.archivedAt != null)))
        .map((project) => ({ value: `${action} ${project.name}`, label: project.name })) ?? [];
      return actions.filter((action) => action.startsWith(prefix)).map((action) => ({ value: action, label: action }));
    },
    async handler(args, ctx) {
      projectCommands++;
      const [, action, value = ""] = /^(\S+)(?:\s+([\s\S]*))?$/.exec(args.trim()) ?? [];
      try {
        if (action === "coordinator" && value) {
          // This is a recovery entry point, not a claim on the launcher.
          const temporary = db ? undefined : openRegistry();
          try { await goHome(value, ctx, temporary ?? requireStore()); }
          finally { temporary?.close(); }
          return;
        }
        const store = requireStore();
        switch (action) {
          case "notifications": await setNotifications(value, ctx); return;
          case "inbox": await showHandoffs(ctx); return;
          case "send":
          case "reply": {
            const [, to, note] = /^(\S+)\s+([\s\S]+)$/.exec(value) ?? [];
            if (!to || !note) throw new Error(action === "send" ? "Use /project send <slug> <message>." : "Use /project reply <id> <message>.");
            ctx.ui.notify(sendHandoff(ctx, { ...(action === "send" ? { project: to } : { replyTo: to }), note }), "info");
            return;
          }
          case "new": {
            const name = value || (ctx.mode === "tui" ? await ctx.ui.input("Name the new project (slug)") : undefined);
            if (name?.trim()) await createFreshProject(name.trim(), ctx);
            return;
          }
          case "close":
            if (value) throw new Error("Use /project close in the project's coordinator.");
            closeProject(ctx);
            return;
          case "reopen": {
            if (store.get(id)?.mode === "read-only") throw new Error("Reopen the project from a normal Pi terminal.");
            if (!value) throw new Error("Use /project reopen <slug>.");
            if (!ctx.isIdle()) throw new Error("Wait for this chat to finish its current turn.");
            if (store.reopenProject(value)) {
              expose(ctx);
              status(ctx);
              ctx.ui.notify(`Reopened ${value}.`, "info");
            }
            await goHome(value, ctx);
            return;
          }
          case "library":
            if (ctx.mode !== "tui") throw new Error("Open the library from the Pi terminal or run pi-projects --web.");
            await showLibrary(value === "--all" ? undefined : value || store.get(id)?.project || undefined, ctx);
            return;
          case "create":
          case "join": {
            const path = ctx.sessionManager.getSessionFile();
            if (action === "create" && path && !existsSync(path)) {
              await createFreshProject(value, ctx);
              return;
            }
            if (action === "create" || !process.env.REX_BLOCK) savedTranscript(path);
            store.attach(value, id, action === "create");
            expose(ctx);
            status(ctx);
            if (action === "create" && ctx.mode === "tui" && process.env.REX_BLOCK) {
              try { await goHome(value, ctx); }
              catch (err) { throw new Error(`Project saved. Run /project coordinator to retry the Rex layout. ${String(err)}`); }
              return;
            }
            break;
          }
          case "task": {
            const task = store.work.saveTask(id, owner, { title: line(value, 160), outcome: value });
            ctx.ui.notify(`Task ${task.id.slice(0, 8)} added to ${task.project}.`, "info");
            return;
          }
          case "accept":
          case "supersede": {
            const entry = store.work.entryStatus(id, owner, value, action === "accept" ? "accepted" : "superseded");
            ctx.ui.notify(`${entry.title}: ${entry.status}.`, "info");
            return;
          }
          case "continue": {
            if (!value) throw new Error("Use /project continue <worker-id>, or select the worker on /projects.");
            if (!ctx.isIdle() || ctx.hasPendingMessages()) throw new Error("Wait for the coordinator to finish its turn.");
            ctx.ui.notify(await continueWorker(value, undefined, ctx), "info");
            return;
          }
          case "start": {
            if (!ctx.isIdle() || ctx.hasPendingMessages()) throw new Error("Wait for this chat to finish its current turn.");
            const self = store.get(id);
            if (self?.project) coordinatorOf(self.project);
            const brief = pendingBrief(ctx);
            if (brief && self?.task && self.project && store.work.task(self.task, self.project).status === "done") {
              throw new Error("Reopen the task before retrying its saved brief.");
            }
            if (brief) startBrief(brief, ctx);
            else if (resumeTicket) startResume(ctx, true);
            else if (!sendAnswer(ctx, true)) throw new Error("This chat has no unsent brief or answer.");
            return;
          }
          case "leave": store.detach(id); expose(ctx); break;
          case "needs": store.report(id, owner, "needs-you", value); break;
          case "done": store.report(id, owner, "done", value); break;
          case "clear": store.report(id, owner, null); break;
          case "parent":
          case "coordinator": {
            const slug = value || store.get(id)?.project;
            if (!slug) throw new Error("Use /project coordinator <project> outside a project.");
            await goHome(slug, ctx);
            return;
          }
          case "park": {
            const self = store.get(id);
            await parkWorker(self, ctx);
            if (self?.project) await goHome(self.project, ctx);
            return;
          }
          case "worker": {
            await launchWorker(value, ctx);
            return;
          }
          case "split": {
            if (!process.env.REX_BLOCK) throw new Error("Open Pi in Rex first.");
            if (value && value !== "all") throw new Error("Use /project split or /project split all.");
            const scope = value === "all" ? null : store.get(id)?.project;
            await rex(["split", "--json", "-b", process.env.REX_BLOCK, "--split=right", "--ratio", "35",
              "--label", "Pi Projects", "--focus=false", "--shell=none",
              "--env", `PI_PROJECTS_DIR=${dirname(resolve(defaultFile()))}`,
              "--", process.execPath, fileURLToPath(new URL("./board.mjs", import.meta.url)), "--watch",
              ...(scope ? [`--project=${scope}`] : [])]);
            return;
          }
          default: ctx.ui.notify(help, "info"); return;
        }
        status(ctx);
        ctx.ui.notify(`Projects: ${action} saved.`, "info");
      } catch (err) { ctx.ui.notify(line(String(err), 350), "error"); }
      finally { projectCommands--; }
    },
  });

  pi.registerCommand("projects", {
    description: "Browse active Pi projects, or use /projects --archived",
    getArgumentCompletions(prefix) {
      const names = ["--archived", "all", ...(db?.work.projects().map(({ name }) => name) ?? [])];
      return [...new Set(names)].filter((name) => name.startsWith(prefix)).map((name) => ({ value: name, label: name }));
    },
    async handler(args, ctx) {
      if (ctx.mode !== "tui") return;
      try {
        const store = requireStore();
        const chat = id;
        const target = args.trim();
        const scope = target && !["all", "--archived"].includes(target) ? target : undefined;
        const project = scope ? store.project(scope) : undefined;
        if (scope && !project) throw new Error(`No project named ${scope}.`);
        const archived = target === "--archived" || project?.archivedAt != null;
        const view: ProjectView = !target && lastBoard?.chat === chat && !lastBoard.archived ? lastBoard.view : { scope };
        if (view.scope && store.project(view.scope)?.archivedAt != null && !archived) view.scope = undefined;
        lastBoard = { chat, view, archived };
        let message: string | undefined;
        while (db === store && id === chat) {
          const action = await browse(() => browseProjects(ctx, {
            snapshot: () => projectSnapshot(store, undefined, archived ? "archived" : "active"),
            current: store.get(chat)?.project ?? null, self: chat, archived,
            rex: Boolean(process.env.REX_BLOCK), readOnly: store.get(chat)?.mode === "read-only", view, message, seen: store.seen,
            onClose: (close) => { closeBoard = close; },
          }));
          if (!action || db !== store || id !== chat) return;
          message = undefined;
          try {
            switch (action.kind) {
              case "handoffs": await showHandoffs(ctx, true); break;
              case "library": await showLibrary(action.project, ctx); return;
              case "new-project": {
                const name = await ctx.ui.input("Name the new project (slug)");
                if (name?.trim()) { await createFreshProject(name.trim(), ctx); return; }
                break;
              }
              case "close-project": {
                const name = store.get(chat)?.project;
                if (name && await ctx.ui.confirm(`Archive ${name} and quit this coordinator?`, "Tasks, library, and chats are kept. Reopen the project at any time.")) {
                  closeProject(ctx);
                  return;
                }
                break;
              }
              case "home":
                if (await goHome(action.project, ctx)) return;
                message = "Switch cancelled.";
                break;
              case "new": {
                if (coordinatorOf(action.project).id !== chat) throw new Error("Open this project's coordinator to create a worker.");
                const title = await ctx.ui.input(action.task ? "Name the worker for this task" : "Name this focused chat");
                if (title?.trim()) { await launchWorker(title, ctx, action.task); return; }
                break;
              }
              case "continue": {
                if (!ctx.isIdle() || ctx.hasPendingMessages()) throw new Error("Wait for the coordinator to finish its turn.");
                message = await continueWorker(action.id, undefined, ctx);
                break;
              }
              case "park": {
                const worker = store.get(action.id);
                if (worker?.parent !== chat) throw new Error("Park a worker only from its project coordinator.");
                const parked = await parkWorker(worker, ctx);
                message = parked ? "Worker parked, still running." : "Worker already hidden.";
                break;
              }
              case "open": {
                const row = store.get(action.id);
                if (!row) throw new Error("This chat is no longer registered.");
                if (await jumpTo(row, ctx)) return;
                message = "Switch cancelled.";
                break;
              }
            }
          } catch (err) { message = line(String(err), 350); }
        }
      } catch (err) { ctx.ui.notify(line(String(err), 350), "error"); }
    },
  });
}
