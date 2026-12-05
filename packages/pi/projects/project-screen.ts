import type { ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { decodeKittyPrintable, Input, matchesKey, wrapTextWithAnsi, type KeyId } from "@earendil-works/pi-tui";
import { blockedTaskIds, boardSelection, groupBoard, sections, stateLabels } from "./board-view.mjs";
import type { Chat as Worker } from "./registry.mjs";
import { clamp, fillScreen, fullScreen, hints, move, screenLayout, selector, singleLine, terminalText } from "./tui-parts.ts";
import type { Entry, Snapshot, Task } from "./work.mjs";

export type ProjectScreenAction =
  | { kind: "home"; project: string }
  | { kind: "new"; project: string; task?: string }
  | { kind: "open" | "park" | "continue"; id: string }
  | { kind: "handoffs" | "new-project" | "close-project" }
  | { kind: "library"; project?: string };

type Ref = { kind: "worker" | "task" | "entry" | "project"; id: string };
type Item = Ref & { title: string; project: string | null; status: string; badge: string };
type Choice = { id: string; label: string; item?: Item };
type Detail = { ref: Ref; scroll: number };
type Popup = "scope" | "filter" | "links" | "help";
type ListView = { scope?: string; tab?: number; filter?: number; cursor?: string; query?: string };
export type ProjectView = ListView & { fromAll?: ListView; history?: Detail[] };

const tabs = ["Overview", "Tasks", "Library"] as const;
const tabKeys = ["1", "2", "3"] as const;
const findKeys = { escape: "cancel", enter: "confirm", up: "up", down: "down", pageUp: "pageUp", pageDown: "pageDown" } as const;
const filters = [sections.map((s) => s.label), ["planned", "in-flight", "blocked", "done"], ["draft", "accepted", "superseded"]];
const taskBadges: Record<string, string> = { planned: "·", "in-flight": "W", blocked: "?", done: "✓" };
const entryBadges: Record<string, string> = { draft: "·", accepted: "✓", superseded: "–" };
const idLabel = (id: string) => id.slice(0, 8);
const itemKey = (ref: Ref) => `${ref.kind}:${ref.id}`;
const itemType = { entry: "Library", worker: "Chat", task: "Task", project: "Project" };

function webLink(source: string, display: string) {
  // Never interpret paths or arbitrary protocols as terminal hyperlinks.
  if (!/^https?:\/\//i.test(source) || /[\s\p{Cc}\p{Cf}]/u.test(source)) return display;
  try {
    const url = new URL(source);
    if (url.protocol === "http:" || url.protocol === "https:") return `\x1b]8;;${url.href}\x1b\\${display}\x1b]8;;\x1b\\`;
  } catch { /* Keep invalid URLs as plain text. */ }
  return display;
}

function catalog(snapshot: Snapshot) {
  const projects = new Map(snapshot.projects.map((project) => [project.name, project]));
  const rows = snapshot.rows.filter((row) => row.project !== null && projects.has(row.project));
  const workers = new Map(rows.map((row) => [row.id, row]));
  const tasks = new Map(snapshot.tasks.map((task) => [task.id, task]));
  const entries = new Map(snapshot.library.map((entry) => [entry.id, entry]));
  const blocked = blockedTaskIds(rows);
  const taskStatus = (task: Task) => task.status !== "done" && blocked.has(task.id) ? "blocked" : task.status;
  const workerItem = (row: Worker, badge = ""): Item => ({
    kind: "worker", id: row.id, title: row.title, project: row.project, badge,
    status: row.project && projects.get(row.project)?.coordinator === row.id
      ? `Coordinator / ${stateLabels[row.state]}` : stateLabels[row.state],
  });
  const taskItem = (task: Task): Item => ({
    kind: "task", id: task.id, title: task.title, project: task.project, status: taskStatus(task), badge: taskBadges[taskStatus(task)],
  });
  const entryItem = (entry: Entry): Item => ({
    kind: "entry", id: entry.id, title: entry.title, project: entry.project,
    status: `${entry.status} / ${entry.kind}`, badge: entryBadges[entry.status],
  });

  return { snapshot: { ...snapshot, rows }, workers, tasks, entries, projects, taskStatus, workerItem, taskItem, entryItem };
}

export async function browseProjects(ctx: ExtensionCommandContext, {
  snapshot, current, self, rex, view, seen, onClose, message, archived = false, readOnly = false,
}: {
  snapshot: () => Snapshot;
  current: string | null;
  self: string;
  rex: boolean;
  archived?: boolean;
  readOnly?: boolean;
  view: ProjectView;
  seen: (id: string, updated: number, reportId: string | null) => boolean;
  onClose: (close?: () => void) => void;
  message?: string;
}): Promise<ProjectScreenAction | undefined> {
  if (ctx.mode !== "tui") return undefined;

  return ctx.ui.custom<ProjectScreenAction | undefined>((tui, theme, keys, done) => {
    const nav = selector(keys);
    const shortcut = (key: KeyId, verb: string) => nav.free(key) ? `${key === "space" ? "Space" : key === "shift+tab" ? "⇧Tab" : key} ${verb}` : "";
    let data = catalog({ rows: [], projects: [], tasks: [], library: [] });
    let { scope, tab = 0, filter = 0, cursor, fromAll } = view;
    let items: Item[] = [];
    let queueCounts: number[] = [];
    let popup: Popup | undefined;
    let choice = 0;
    const history: Detail[] = view.history?.map((detail) => ({ ...detail })) ?? [];
    let helpScroll = 0;
    let page = 1;
    let maxScroll = 0;
    let renderedWorker: Worker | undefined;
    let feedback = message;
    let refreshError: string | undefined;
    let refreshPending = true;
    let closed = false;
    let tick: ReturnType<typeof setInterval> | undefined;
    const search = new Input({ prompt: "Find: ", placeholder: "title, project, or text" });
    search.setValue(view.query ?? "");
    let findOrigin: { query: string; cursor?: string } | undefined;
    let focused = false;
    const startFind = () => { findOrigin = { query: search.getValue(), cursor }; search.focused = focused; };
    const stopFind = () => { findOrigin = undefined; search.focused = false; };
    const listView = (): ListView => ({ scope, tab, filter, cursor, query: search.getValue() });

    const notify = (message: string) => { if (!closed) { feedback = message; tui.requestRender(); } };
    // Keep the picker in this component, but guard the caller's lifecycle hook even if it returns a promise.
    const closeHook = (callback?: () => void) => {
      const failed = (err: unknown) => {
        const message = `Projects close hook: ${singleLine(String(err)).slice(0, 250)}`;
        if (!closed) notify(message);
        else {
          try { ctx.ui.notify(message, "warning"); }
          catch { /* Pi may already be tearing down its UI. */ }
        }
      };
      try { void Promise.resolve(onClose(callback)).catch(failed); }
      catch (err) { failed(err); }
    };
    const close = (action?: ProjectScreenAction) => {
      if (closed) return;
      closed = true;
      if (tick !== undefined) clearInterval(tick);
      Object.assign(view, listView(), { fromAll, history });
      try { done(action); }
      finally { closeHook(); }
    };

    const scopedTo = (project: string | null) => project !== null && (scope === undefined || project === scope);
    const rebuild = () => {
      const index = items.findIndex((item) => itemKey(item) === cursor);
      const query = search.getValue();
      const terms = query.toLowerCase().trim().split(/\s+/).filter(Boolean);
      const matches = (...fields: (string | null)[]) => {
        const haystack = fields.join(" ").toLowerCase();
        return terms.every((term) => haystack.includes(term));
      };
      if (tab === 0) {
        const groups = groupBoard(data.snapshot.rows.filter((row) => scopedTo(row.project)), { query });
        const pendingTasks = data.snapshot.tasks.filter((task) => scopedTo(task.project) &&
          matches(task.title, task.project, task.nextAction, task.outcome, idLabel(task.id)));
        const queues = groups.map((group) => {
          const status = group.key === "attention" ? "blocked" : group.key === "active" ? "in-flight" : null;
          return [...pendingTasks.filter((task) => data.taskStatus(task) === status).map(data.taskItem),
            ...group.rows.map((row) => data.workerItem(row, group.badge))];
        });
        queueCounts = queues.map((queue) => queue.length);
        items = (filter ? queues.slice(filter - 1, filter) : queues).flat();
        if (!scope && !filter) items.push(...data.snapshot.projects.filter((p) => matches(p.name))
          .map((p): Item => ({ kind: "project", id: p.name, project: p.name, title: p.name, status: "Project", badge: "@" })));
      } else if (tab === 1) {
        items = data.snapshot.tasks.filter((task) => scopedTo(task.project)
          && (!filter || data.taskStatus(task) === filters[tab][filter - 1])
          && matches(task.title, task.project, task.outcome, task.owner, task.nextAction, task.verification, data.taskStatus(task), idLabel(task.id)))
          .sort((a, b) => b.updated - a.updated).map(data.taskItem);
      } else {
        items = data.snapshot.library.filter((entry) => scopedTo(entry.project)
          && (!filter || entry.status === filters[tab][filter - 1])
          && matches(entry.title, entry.project, entry.body, entry.kind, entry.status, entry.source, idLabel(entry.id)))
          .sort((a, b) => b.updated - a.updated).map(data.entryItem);
      }
      cursor = boardSelection(items.map((item) => ({ id: itemKey(item) })), cursor, index);
    };
    // Publish the refreshed selection with its frame. Between timer and paint,
    // Enter must still target the row currently shown, not a fallback neighbor.
    const requestRefresh = () => { refreshPending = true; tui.requestRender(); };
    const refresh = () => {
      refreshPending = false;
      try {
        const detail = history.at(-1);
        const before = detail?.ref.kind === "worker" ? data.workers.get(detail.ref.id) : undefined;
        data = catalog(snapshot());
        const after = before ? data.workers.get(before.id) : undefined;
        if (detail && before && after && (before.reportId !== after.reportId || before.note !== after.note ||
          (after.state === "ready" && before.updated !== after.updated))) detail.scroll = 0;
        rebuild();
        refreshError = undefined;
      }
      catch (err) { refreshError = `Could not refresh projects: ${singleLine(String(err)).slice(0, 250)}`; }
    };
    const selected = () => items.find((item) => itemKey(item) === cursor);
    const resolve = (ref: Ref): Item | undefined => {
      if (ref.kind === "worker") { const row = data.workers.get(ref.id); return row && data.workerItem(row); }
      if (ref.kind === "task") { const task = data.tasks.get(ref.id); return task && data.taskItem(task); }
      if (ref.kind === "entry") { const entry = data.entries.get(ref.id); return entry && data.entryItem(entry); }
      return undefined;
    };
    const activeDetail = () => history.at(-1);
    const activeItem = () => { const detail = activeDetail(); return detail ? resolve(detail.ref) : selected(); };
    const projectFor = (item?: Item) => data.projects.get((item ? item.project : scope ?? current) ?? "");
    const rowFor = (item?: Item) => item?.kind === "worker" ? data.workers.get(item.id) : undefined;
    const openLabel = (row?: Worker) => {
      if (!row || archived) return "";
      if (row.id === self) return "Return to chat";
      if (rex) return row.attached ? row.block ? "Show in Rex" : "" : row.path ? "Reopen chat" : "";
      return !row.attached && row.path && !readOnly ? "Resume here" : "";
    };
    const openChat = (row: Worker) => close(row.id === self ? undefined : { kind: "open", id: row.id });
    const parkable = (row?: Worker) => Boolean(!archived && rex && row?.parent === self && row.block && row.id !== self
      && row.project && data.projects.get(row.project)?.coordinator === self);
    const canContinue = (row?: Worker) => Boolean(!archived && rex && row?.parent === self && row.delegated && !row.attached &&
      row.path && row.reportId && row.task && data.tasks.get(row.task)?.status !== "done");
    const workerTask = (item?: Item) => item?.kind === "task" ? data.tasks.get(item.id) : undefined;
    const canNew = (item?: Item) => Boolean(!archived && rex && projectFor(item)?.coordinator === self && workerTask(item)?.status !== "done");
    const canClose = () => !archived && !!current && data.projects.get(current)?.coordinator === self;
    const linksFor = (ref: Ref): Item[] => {
      const taskId = ref.kind === "task" ? ref.id : ref.kind === "worker"
        ? data.workers.get(ref.id)?.task : data.entries.get(ref.id)?.task;
      if (!taskId) return [];
      const task = data.tasks.get(taskId);
      return [
        ...(task && ref.kind !== "task" ? [data.taskItem(task)] : []),
        ...data.snapshot.rows.filter((row) => row.task === taskId && !(ref.kind === "worker" && row.id === ref.id)).map((row) => data.workerItem(row)),
        ...data.snapshot.library.filter((entry) => entry.task === taskId && !(ref.kind === "entry" && entry.id === ref.id)).map(data.entryItem),
      ];
    };
    const choices = (kind: Popup): Choice[] => {
      if (kind === "scope") return [{ id: "", label: archived ? "Archived projects" : "All projects" }, ...[...data.projects.values()]
        .sort((a, b) => a.name.localeCompare(b.name)).map(({ name }) => ({ id: name, label: name === current ? `${name} (current)` : name }))];
      if (kind === "filter") return [tab === 0 ? "All queues" : "All statuses", ...filters[tab]]
        .map((label, i) => ({ id: String(i), label: tab === 0 && i ? `${label} (${queueCounts[i - 1] ?? 0})` : label }));
      if (kind === "links") {
        const detail = activeDetail();
        return detail ? linksFor(detail.ref).map((item) => ({ id: itemKey(item), item,
          label: `${item.title} · ${itemType[item.kind]} · ${item.status}` })) : [];
      }
      return [];
    };
    // Keep the selected option stable across live refreshes, not just at its old index.
    let choiceId: string | undefined;
    const choiceIndex = (list: Choice[]) => {
      const i = list.findIndex((option) => option.id === choiceId);
      return i < 0 ? clamp(choice, list.length - 1) : i;
    };
    const showPopup = (next: Popup) => {
      popup = next;
      choice = next === "filter" ? filter : 0;
      choiceId = next === "scope" ? scope ?? "" : choices(next)[choice]?.id;
      helpScroll = 0;
    };
    const loadList = (next: ListView) => {
      ({ scope, tab = 0, filter = 0, cursor } = next);
      history.length = 0;
      search.setValue(next.query ?? "");
      rebuild();
    };
    const setScope = (next?: string) => {
      if (scope === next) return;
      if (!scope) fromAll = listView();
      loadList(next ? { scope: next, tab } : fromAll ?? { tab });
      if (!next) fromAll = undefined;
    };
    const read = (ref: Ref) => {
      const earlier = history.findIndex((detail) => itemKey(detail.ref) === itemKey(ref));
      if (earlier >= 0) history.length = earlier + 1;
      else history.push({ ref, scroll: 0 });
      maxScroll = 0;
      renderedWorker = undefined;
    };

    const jumpQueue = (key: "attention" | "ready") => {
      loadList({ scope, tab: 0, filter: sections.findIndex((s) => s.key === key) + 1 });
      const chat = items.find((item) => item.kind === "worker");
      if (chat) cursor = itemKey(chat);
    };
    const select = (action: ReturnType<typeof nav.input>) => {
      const index = items.findIndex((candidate) => itemKey(candidate) === cursor);
      const next = items[move(action, index, page, items.length - 1)];
      if (next) cursor = itemKey(next);
    };
    const enterItem = (item?: Item) => {
      if (!item) return;
      const row = rowFor(item);
      if (row && openLabel(row)) openChat(row);
      else if (item.kind === "project") setScope(item.id);
      else read(item);
    };

    const handleInput = (key: string) => {
      if (closed) return;
      feedback = undefined;
      if (findOrigin) {
        // Plain text belongs to Input even when a list navigation key is
        // remapped to a letter. The physical arrows/Enter still work in Find.
        const physical = (Object.keys(findKeys) as (keyof typeof findKeys)[]).find((candidate) => matchesKey(key, candidate));
        const printable = (key.length === 1 && !/\p{Cc}/u.test(key)) || decodeKittyPrintable(key) !== undefined;
        const action = physical ? findKeys[physical] : printable ? undefined : nav.input(key, false);
        if (action === "cancel") {
          search.setValue(findOrigin.query);
          cursor = findOrigin.cursor;
          stopFind();
          rebuild();
        } else if (action === "confirm") {
          if (selected()) { stopFind(); enterItem(selected()); }
        } else if (action) select(action);
        else if (matchesKey(key, "tab") || (!printable && keys.matches(key, "tui.input.tab"))) stopFind();
        else {
          const previous = search.getValue();
          search.handleInput(key);
          const safe = terminalText(search.getValue()).replace(/\n/g, " ");
          if (safe !== search.getValue()) search.setValue(safe);
          if (safe !== previous) { cursor = undefined; rebuild(); }
        }
        return;
      }
      const action = nav.input(key);
      const tabKey = keys.matches(key, "tui.input.tab");
      const detail = activeDetail();
      if (!action && !tabKey && matchesKey(key, "q")) return close();
      if (popup) {
        if (action === "cancel") { popup = undefined; return; }
        if (popup === "help") { helpScroll = move(action, helpScroll, page, maxScroll); return; }
        const list = choices(popup);
        const index = choiceIndex(list);
        const option = list[index];
        if (action === "confirm" && option) {
          if (popup === "scope") setScope(option.id || undefined);
          else if (popup === "filter") { filter = Number(option.id); rebuild(); }
          else if (option.item) read(option.item);
          popup = undefined;
        } else if (action) {
          choice = move(action, index, page, list.length - 1);
          choiceId = list[choice]?.id;
        } else if (popup === "links" && matchesKey(key, "o")) {
          const row = rowFor(option?.item);
          if (row && openLabel(row)) openChat(row);
        } else if (popup === "scope" && tabKey) popup = undefined;
        return;
      }
      if (action === "cancel") {
        if (detail) { history.pop(); renderedWorker = undefined; maxScroll = 0; }
        else if (scope && fromAll) setScope();
        else close();
        return;
      }
      if (action === "confirm") {
        if (!detail) enterItem(selected());
        return;
      }
      if (action) {
        if (detail) detail.scroll = move(action, detail.scroll, page, maxScroll);
        else select(action);
        return;
      }
      const item = activeItem();
      const project = projectFor(item);
      const row = rowFor(item);
      if (tabKey) { showPopup("scope"); return; }
      if (matchesKey(key, "?")) { showPopup("help"); return; }
      if (matchesKey(key, "h")) return close({ kind: "handoffs" });
      if (matchesKey(key, "w")) return close({ kind: "library", project: scope });
      if (matchesKey(key, "shift+n") && !readOnly) return close({ kind: "new-project" });
      if (matchesKey(key, "x") && canClose()) return close({ kind: "close-project" });
      if (!archived && matchesKey(key, "g") && project) return close({ kind: "home", project: project.name });
      if (!archived && matchesKey(key, "c") && current) return close({ kind: "home", project: current });
      if (matchesKey(key, "n") && project && canNew(item)) return close({ kind: "new", project: project.name, task: workerTask(item)?.id });
      if (matchesKey(key, "p") && row && parkable(row)) return close({ kind: "park", id: row.id });
      if (matchesKey(key, "shift+c") && row && canContinue(row)) return close({ kind: "continue", id: row.id });
      if (matchesKey(key, "o") && row && openLabel(row)) return openChat(row);
      if (matchesKey(key, "shift+tab")) { setScope(); return; }
      if (matchesKey(key, "s") && item?.project) { setScope(item.project); return; }
      if (matchesKey(key, "b")) { jumpQueue("attention"); return; }
      if (matchesKey(key, "r")) { jumpQueue("ready"); return; }
      const directTab = tabKeys.findIndex((candidate) => matchesKey(key, candidate));
      const nextTab = directTab >= 0 ? directTab
        : !detail && matchesKey(key, "left") ? (tab + tabs.length - 1) % tabs.length
        : !detail && matchesKey(key, "right") ? (tab + 1) % tabs.length : tab;
      if (nextTab !== tab) { loadList({ scope, tab: nextTab }); return; }
      if (detail && directTab === tab) { history.length = 0; return; }
      if (detail) {
        if (matchesKey(key, "l") && linksFor(detail.ref).length) { showPopup("links"); return; }
        if (matchesKey(key, "a") && row?.id === renderedWorker?.id && renderedWorker?.state === "ready") {
          const { id, updated, reportId } = renderedWorker;
          renderedWorker = undefined;
          feedback = seen(id, updated, reportId) ? "Result marked seen." : "Result changed. Review the latest version first.";
          requestRefresh();
        }
        return;
      }
      if (matchesKey(key, "/")) { startFind(); return; }
      if (matchesKey(key, "f")) { showPopup("filter"); return; }
      if (matchesKey(key, "0")) { loadList({ scope, tab }); return; }
      if (item && item.kind !== "project" && matchesKey(key, "space")) read(item);
    };

    const help = [
      hints(shortcut("b", "Needs you"), shortcut("r", "Ready to read"), shortcut("0", "Reset search and filter")),
      hints(shortcut("1", "Overview"), shortcut("2", "Tasks"), shortcut("3", "Library")),
      hints(nav.label("tab", "Choose project"), shortcut("shift+tab", "All projects"), shortcut("s", "Selected project")),
      hints(shortcut("/", "Find"), shortcut("f", "Filter"), "←/→ Change view"),
      hints(nav.move && `${nav.move} Move`, nav.hint("pageUp") && nav.hint("pageDown") && `${nav.hint("pageUp")}/${nav.hint("pageDown")} Page`, "Home/End First/last"),
      hints(nav.label("confirm", "Open selected"), shortcut("space", "Preview")),
      hints(shortcut("l", "Related work in detail"), shortcut("o", "Open related chat directly")),
      hints(shortcut("g", "Selected project's Coordinator"), shortcut("c", "My Coordinator"), shortcut("shift+c", "Continue selected closed worker")),
      hints(shortcut("a", "Mark visible result seen"), shortcut("h", "Handoffs for this chat")),
      hints(shortcut("p", "Park my worker"), shortcut("n", "New worker (Rex Coordinator)")),
      hints(shortcut("shift+n", "New project"), shortcut("w", "Web library"), shortcut("x", "Archive my project (Coordinator)")),
      hints(nav.label("cancel", "Back"), shortcut("q", "Close board")),
    ].filter(Boolean);
    const detailLines = (item: Item, width: number) => {
      const wrap = (value: string) => terminalText(value).split("\n").flatMap((line) => wrapTextWithAnsi(line, width));
      const lines = [...wrap(item.title).map((s) => theme.fg("accent", s)),
        theme.fg("dim", singleLine(`${item.project ?? "Unfiled"} · ${item.status} · ${idLabel(item.id)}`))];
      const field = (name: string, value: string | null | undefined, link = false) => {
        if (!value?.trim()) return undefined;
        const body = wrap(value).map((part) => link ? webLink(value, part) : part);
        const start = lines.length + 2;
        lines.push("", theme.fg("muted", name), ...body);
        return { start, end: start + body.length };
      };
      const worker = rowFor(item);
      const task = workerTask(item);
      const entry = item.kind === "entry" ? data.entries.get(item.id) : undefined;
      let result: ReturnType<typeof field>;
      if (worker) {
        if (worker.state === "ready") result = field("Ready report", worker.note ?? "Turn finished. Open the chat for the conversation.");
        else field(worker.state === "needs-you" ? "Question" : "Note", worker.note);
        if (worker.reportNote !== worker.note) field("Last report", worker.reportNote);
        if (worker.resumePrompt !== worker.note) field("Continuation", worker.resumePrompt);
        field("Chat", worker.id === self ? "This terminal" : worker.attached
          ? worker.block ? "Live in Rex (may be hidden)" : "Open in another Pi terminal"
          : worker.path ? "Saved, not running" : "No saved transcript yet");
        field("Checkout", worker.cwd);
      }
      if (task) {
        if (data.taskStatus(task) === "blocked" && task.status !== "blocked") {
          field("Blocked", `A linked chat needs you. Recorded status: ${task.status}.`);
        }
        field("Next action", task.nextAction);
        field("Outcome", task.outcome);
        field("Verification", task.verification);
        field("Owner", task.owner);
      }
      if (entry) { field("Note", entry.body); field("Source", entry.source, true); }
      const updated = worker?.updated ?? task?.updated ?? entry?.updated;
      if (updated !== undefined) field("Updated", new Date(updated).toLocaleString());
      return { lines, result };
    };

    tick = setInterval(requestRefresh, 1500);
    tick.unref();
    closeHook(() => close());
    return {
      get focused() { return focused; },
      set focused(value: boolean) { focused = value; search.focused = value && Boolean(findOrigin); },
      invalidate() { search.invalidate(); },
      dispose() { close(); },
      handleInput(key: string) {
        try { handleInput(key); }
        catch (err) { feedback = singleLine(String(err)).slice(0, 250); }
        if (!closed) tui.requestRender();
      },
      render(width: number) {
        if (refreshPending) refresh();
        const height = Math.max(1, tui.terminal.rows);
        const compact = width < 45 || height < 8;
        const indent = width > 50 ? "  " : "";
        const inner = Math.max(1, width - indent.length);
        const detail = activeDetail();
        const item = activeItem();
        const project = projectFor(item);
        const worker = rowFor(item);
        const linked = detail && !popup ? linksFor(detail.ref) : [];
        const scopeLabel = archived ? scope ? `${scope} (archived)` : "Archived projects" : scope ?? "All projects";
        const status = feedback ?? refreshError;
        const title = compact ? scopeLabel : `Projects / ${scopeLabel}`;
        const activeTab = tabs[tab];
        const filterLabel = filters[tab][filter - 1];
        const header = [theme.fg("accent", compact && !detail && !popup ? hints(title, activeTab) : title)];
        const footer: string[] = [];
        const back = nav.label("cancel", detail || popup ? "Back" : scope && fromAll ? "All projects" : "Close");
        const target = !archived && project ? shortcut("g", `Coordinator: ${project.name}`) : "";
        const currentTarget = !archived && current && current !== project?.name ? shortcut("c", `My Coordinator: ${current}`) : "";
        const actions = () => hints(!readOnly && shortcut("shift+n", "New project"), shortcut("w", "Web library"),
          canClose() && shortcut("x", "Archive project"), target, currentTarget);
        if (popup) {
          header.push(theme.fg("muted", { scope: "Choose project", filter: tab === 0 ? "Filter by queue" : "Filter by status", links: "Related work", help: "Keyboard help" }[popup]));
          const options = choices(popup);
          const relatedChat = popup === "links" ? rowFor(options[choiceIndex(options)]?.item) : undefined;
          const relatedOpen = openLabel(relatedChat);
          footer.push(hints(back, popup !== "help" && nav.label("confirm", popup === "links" ? "Details" : "Select"), relatedOpen && shortcut("o", relatedOpen)));
        } else if (detail) {
          header.push(theme.fg("muted", { worker: "Chat detail", task: "Task detail", entry: "Library note", project: "Project detail" }[detail.ref.kind]));
          // Keep the footer height stable while report text scrolls into view.
          footer.push("", actions(), hints(shortcut("b", "Blockers"), shortcut("r", "Results"), shortcut("h", "My handoffs"), shortcut("?", "Help")));
        } else {
          if (!compact) header.push(tabs.map((name, i) => theme.fg(i === tab ? "accent" : "dim", i === tab ? `[${i + 1} ${name}]` : `${i + 1} ${name}`)).join("  "));
          if (!compact || filterLabel) header.push(theme.fg("muted", hints(filterLabel ?? (tab === 0 ? "All queues" : "All statuses"),
            `${items.length} shown`, tab === 0 && shortcut("b", `Needs you ${queueCounts[0] ?? 0}`), tab === 0 && shortcut("r", `Results ${queueCounts[2] ?? 0}`))));
          if (findOrigin) {
            const input = search.render(inner);
            if (compact) header.unshift(...input);
            else header.push(...input);
          } else if (search.getValue()) header.push(theme.fg("muted", `Find: ${singleLine(search.getValue())}`));
          const verb = item?.kind === "project" ? "Drill in" : openLabel(worker) || (worker ? "Read chat" : item?.kind === "task" ? "Read task" : "Read note");
          const enter = nav.label("confirm", verb);
          footer.push(hints(compact ? back : enter, compact ? enter : back,
            worker && openLabel(worker) && shortcut("space", "Preview"), shortcut("?", "Help")));
          if (findOrigin) {
            footer[0] = hints(`Enter ${verb}`, "Tab Keep filter", "Esc Cancel");
            footer.push("↑/↓ Select a match");
          } else {
            footer.push(actions(), hints(nav.label("tab", "Project"), shortcut("/", "Find"), shortcut("f", "Filter"),
              shortcut("h", "My handoffs"), canNew(item) && shortcut("n", workerTask(item) ? "New task worker" : "New worker"),
              parkable(worker) && shortcut("p", "Park"), canContinue(worker) && shortcut("shift+c", "Continue worker")));
          }
        }
        const preview = !compact && !detail && !popup && !findOrigin && height >= 16
          ? worker?.note ?? workerTask(item)?.nextAction ?? (item?.kind === "entry" ? data.entries.get(item.id)?.body : null) : null;
        if (preview) footer.unshift(theme.fg("text", `— ${singleLine(preview)}`));
        if (status) footer.unshift(theme.fg("warning", singleLine(status)));
        const layout = screenLayout(height, header, footer);
        const { top, bottom } = layout;
        page = layout.page;
        let body: string[];
        renderedWorker = undefined;
        const listPage = <T,>(list: T[], index: number, format: (value: T) => string) => {
          const start = Math.floor(Math.max(0, index) / page) * page;
          return list.slice(start, start + page).map((value, i) => {
            const selected = start + i === index;
            return theme.fg(selected ? "accent" : "text", `${selected ? "›" : " "} ${singleLine(format(value))}`);
          });
        };
        if (popup === "help") {
          const lines = help.flatMap((line) => wrapTextWithAnsi(line, inner));
          maxScroll = Math.max(0, lines.length - page);
          helpScroll = clamp(helpScroll, maxScroll);
          body = lines.slice(helpScroll, helpScroll + page);
        } else if (popup) {
          const list = choices(popup);
          body = list.length ? listPage(list, choiceIndex(list), (option) => option.label) : ["No linked items."];
        } else if (detail) {
          const { lines, result } = item ? detailLines(item, Math.min(inner, 110))
            : { lines: ["This item is no longer in the registry."], result: undefined };
          maxScroll = Math.max(0, lines.length - page);
          detail.scroll = clamp(detail.scroll, maxScroll);
          body = lines.slice(detail.scroll, detail.scroll + page);
          if (maxScroll && top.length > 1) top[1] += theme.fg("dim", ` · ${detail.scroll + 1}–${detail.scroll + body.length}/${lines.length}`);
          if (result && result.start < detail.scroll + page && result.end > detail.scroll) renderedWorker = worker;
          const slot = status ? 1 : 0;
          if (slot < bottom.length) bottom[slot] = hints(
            renderedWorker && shortcut("a", "Mark seen"), back,
            openLabel(worker) && shortcut("o", openLabel(worker)),
            linked.length > 0 && shortcut("l", `Related (${linked.length})`),
            nav.move && `${nav.move} Scroll`,
          );
        } else {
          body = items.length ? listPage(items, items.findIndex((item) => itemKey(item) === cursor), (item) => {
            const row = rowFor(item);
            const unread = row?.unreadHandoffs ? ` H${row.unreadHandoffs}` : "";
            const location = scope === undefined && item.kind !== "project" ? ` · ${item.project ?? "Unfiled"}` : "";
            const here = row?.id === self ? " (here)" : "";
            return `${item.badge} ${item.title}${unread}${here}${location} · ${item.status}`;
          }) : [!archived && !data.projects.size && !readOnly ? "No active projects. Press Shift+N to start one."
            : `No matching ${tab === 0 ? "work" : tab === 1 ? "tasks" : "library notes"}.`];
        }
        // Fill the viewport rectangle so old transcript lines don't show through.
        return fillScreen(top, body, bottom.map((line) => theme.fg("dim", line)), width, page, indent);
      },
    };
  }, fullScreen);
}
