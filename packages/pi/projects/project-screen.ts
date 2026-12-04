import type { ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { decodeKittyPrintable, Input, matchesKey, wrapTextWithAnsi, type KeyId } from "@earendil-works/pi-tui";
import { blockedTaskIds, boardSelection, stateLabels } from "./board-view.mjs";
import { fit, fitHints, inboxQueues, inboxSections, itemKey, itemType, listRow, sectionWindow, type Item, type Ref } from "./project-board-view.ts";
import type { Chat as Worker } from "./registry.mjs";
import { clamp, fillScreen, fullScreen, hints, move, screenLayout, selector, singleLine, terminalText } from "./tui-parts.ts";
import type { Entry, Snapshot, Task } from "./work.mjs";

export type ProjectScreenAction =
  | { kind: "home"; project: string }
  | { kind: "new"; project: string; task?: string }
  | { kind: "open" | "park" | "continue"; id: string }
  | { kind: "decide"; id: string; question: string }
  | { kind: "handoffs" | "new-project" | "close-project" }
  | { kind: "library"; project?: string };

type Choice = { id: string; label: string; item?: Item };
type Anchor = { field: string; offset: number };
type Detail = { ref: Ref; scroll: number; anchor?: Anchor };
type Popup = "scope" | "filter" | "links" | "help" | "actions";
type ListView = { scope?: string; tab?: number; filter?: number; cursor?: string; query?: string; windowAnchor?: string };
export type ProjectView = ListView & { fromAll?: ListView; history?: Detail[] };

const tabs = ["Overview", "Tasks", "Library"] as const;
const tabKeys = ["1", "2", "3"] as const;
const findKeys = { escape: "cancel", enter: "confirm", up: "up", down: "down", pageUp: "pageUp", pageDown: "pageDown" } as const;
const filters = [inboxSections.map(s => s.label), ["planned", "in-flight", "blocked", "done"], ["draft", "accepted", "superseded"]];
const idLabel = (id: string) => id.slice(0, 8);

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
  const workerItem = (row: Worker): Item => ({
    kind: "worker", id: row.id, title: row.title, project: row.project, status: stateLabels[row.state],
  });
  const taskItem = (task: Task): Item => ({
    kind: "task", id: task.id, title: task.title, project: task.project, status: taskStatus(task),
  });
  const entryItem = (entry: Entry): Item => ({
    kind: "entry", id: entry.id, title: entry.title, project: entry.project, status: `${entry.status} / ${entry.kind}`,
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
    const keyName = (key: KeyId) => key === "space" ? "Space" : key === "shift+tab" ? "⇧Tab"
      : key.startsWith("shift+") ? `Shift+${key.slice(6).toUpperCase()}` : key;
    const shortcut = (key: KeyId, verb: string) => nav.free(key) ? `${keyName(key)} ${verb}` : "";
    let data = catalog({ rows: [], projects: [], tasks: [], library: [] });
    let { scope, tab = 0, filter = 0, cursor, windowAnchor, fromAll } = view;
    const actionsKey = (["m", "shift+m", "`", "shift+a"] as KeyId[]).find(nav.free);
    let items: Item[] = [];
    let queueCounts: number[] = [];
    let popup: Popup | undefined;
    let choice = 0;
    const history: Detail[] = view.history?.map((detail) => ({ ...detail })) ?? [];
    let helpScroll = 0;
    let page = 1;
    let maxScroll = 0;
    let renderedReport: { worker: Worker; width: number; height: number } | undefined;
    let feedback = message;
    let refreshError: string | undefined;
    let refreshPending = true;
    let closed = false;
    let tick: ReturnType<typeof setInterval> | undefined;
    const search = new Input({ prompt: "Find: ", placeholder: "title, project, or text" });
    search.setValue(view.query ?? "");
    let findOrigin: { query: string; cursor?: string; windowAnchor?: string } | undefined;
    let focused = false;
    const startFind = () => { findOrigin = { query: search.getValue(), cursor, windowAnchor }; search.focused = focused; };
    const stopFind = () => { findOrigin = undefined; search.focused = false; };
    const listView = (): ListView => ({ scope, tab, filter, cursor, windowAnchor, query: search.getValue() });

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
        const queues = inboxQueues(data.snapshot, scope, query, data.taskItem, data.workerItem);
        queueCounts = queues.map(queue => queue.items.length);
        items = (filter ? queues.slice(filter - 1, filter) : queues).flatMap(queue => queue.items);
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
          (after.state === "ready" && before.updated !== after.updated))) {
          detail.scroll = 0;
          detail.anchor = undefined;
        }
        rebuild();
        refreshError = undefined;
      }
      catch (err) { refreshError = `Stale · refresh failed: ${singleLine(String(err)).slice(0, 250)}`; }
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
      if (rex) return row.attached ? row.block ? "Show in Rex" : "" : row.durable || row.path ? "Open chat" : "";
      return !row.attached && row.path && !readOnly ? "Resume here" : "";
    };
    const openChat = (row: Worker) => close(row.id === self ? undefined : { kind: "open", id: row.id });
    const parkable = (row?: Worker) => Boolean(!archived && rex && row?.parent === self && row.block && row.id !== self
      && row.project && data.projects.get(row.project)?.coordinator === self);
    const canContinue = (row?: Worker) => Boolean(!archived && row?.parent === self && row.durable &&
      row.reportId && row.task && data.tasks.get(row.task)?.status !== "done");
    const workerTask = (item?: Item) => item?.kind === "task" ? data.tasks.get(item.id) : undefined;
    const canNew = (item?: Item) => Boolean(!archived && rex && projectFor(item)?.coordinator === self && workerTask(item)?.status !== "done");
    const canClose = () => !archived && !!current && data.projects.get(current)?.coordinator === self;
    const contextActions = (item?: Item) => {
      const project = projectFor(item);
      const row = rowFor(item);
      const actions: { key: KeyId; label: string; action: ProjectScreenAction }[] = [];
      const add = (key: KeyId, label: string, action: ProjectScreenAction) => actions.push({ key, label, action });
      if (!archived && project) add("g", `Coordinator: ${project.name}`, { kind: "home", project: project.name });
      if (!archived && current && current !== project?.name) add("c", `My Coordinator: ${current}`, { kind: "home", project: current });
      if (project && canNew(item)) add("n", workerTask(item) ? "New task worker" : "New worker", { kind: "new", project: project.name, task: workerTask(item)?.id });
      if (row && parkable(row)) add("p", "Park worker tab", { kind: "park", id: row.id });
      if (row && canContinue(row)) add("shift+c", "Prepare continuation", { kind: "continue", id: row.id });
      if (!archived && row?.parent === self && row.durable && row.reportState === "needs-you" && row.reportId &&
          row.note?.startsWith("Approval required: ")) add("a", "Review exact tool request", { kind: "decide", id: row.id, question: row.reportId });
      if (!readOnly) add("shift+n", "New project", { kind: "new-project" });
      add("w", "Web Library", { kind: "library", project: scope });
      if (canClose()) add("x", `Archive project: ${current}`, { kind: "close-project" });
      return actions;
    };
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
      if (kind === "actions") return contextActions(activeItem()).map(({ key, label }) => ({
        id: key, label: nav.free(key) ? `${keyName(key).padEnd(9)} ${label}` : label,
      }));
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
      ({ scope, tab = 0, filter = 0, cursor, windowAnchor } = next);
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
      renderedReport = undefined;
    };

    const jumpQueue = (key: "attention" | "ready") => {
      loadList({ scope, tab: 0, filter: inboxSections.findIndex(s => s.key === key) + 1 });
      cursor = items[0] && itemKey(items[0]);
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
          ({ cursor, windowAnchor } = findOrigin);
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
          if (safe !== previous) { cursor = windowAnchor = undefined; rebuild(); }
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
          else if (popup === "actions") {
            const command = contextActions(activeItem()).find(command => command.key === option.id);
            if (command) return close(command.action);
          } else if (option.item) read(option.item);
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
        if (detail) { history.pop(); renderedReport = undefined; maxScroll = 0; }
        else if (scope && fromAll) setScope();
        else close();
        return;
      }
      if (action === "confirm") {
        if (!detail) enterItem(selected());
        return;
      }
      if (action) {
        if (detail) {
          detail.scroll = move(action, detail.scroll, page, maxScroll);
          detail.anchor = undefined;
          renderedReport = undefined;
        } else select(action);
        return;
      }
      const item = activeItem();
      const row = rowFor(item);
      if (tabKey) { showPopup("scope"); return; }
      if (matchesKey(key, "?")) { showPopup("help"); return; }
      if (actionsKey && matchesKey(key, actionsKey)) { showPopup("actions"); return; }
      if (matchesKey(key, "h")) return close({ kind: "handoffs" });
      if (!archived && current && matchesKey(key, "c")) return close({ kind: "home", project: current });
      const command = contextActions(item).find(command => nav.free(command.key) && matchesKey(key, command.key));
      if (command) return close(command.action);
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
        if (matchesKey(key, "a") && renderedReport && row?.id === renderedReport.worker.id &&
            renderedReport.width === tui.terminal.columns && renderedReport.height === tui.terminal.rows) {
          const { id, updated, reportId } = renderedReport.worker;
          renderedReport = undefined;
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
      hints(nav.label("confirm", "Open selected"), shortcut("space", "Details"), actionsKey && shortcut(actionsKey, "Actions")),
      hints(shortcut("l", "Related work in detail"), shortcut("o", "Open related chat directly")),
      hints(shortcut("g", "Selected project's Coordinator"), shortcut("c", "My Coordinator"), shortcut("shift+c", "Prepare continuation")),
      hints(shortcut("a", "Mark visible result seen"), shortcut("h", "Handoffs for this chat")),
      hints(shortcut("p", "Park my worker"), shortcut("n", "New worker (Rex Coordinator)")),
      hints(shortcut("shift+n", "New project"), shortcut("w", "Web library"), shortcut("x", "Archive my project (Coordinator)")),
      hints(nav.label("cancel", "Back"), shortcut("q", "Close board")),
    ].filter(Boolean);
    const detailLines = (item: Item, width: number, passive = false) => {
      const lines: string[] = [];
      const anchors: Anchor[] = [];
      const add = (field: string, offset: number, text: string) => { lines.push(text); anchors.push({ field, offset }); };
      const wrap = (field: string, value: string, style: (line: string) => string) => {
        let offset = 0;
        for (const raw of terminalText(value).split("\n")) {
          let fragment = 0;
          for (const part of wrapTextWithAnsi(raw, width)) {
            const start = raw.indexOf(part.trim(), fragment);
            if (start !== -1) fragment = start;
            add(field, offset + fragment, style(part));
            fragment += part.trim().length;
          }
          offset += raw.length + 1;
        }
      };
      wrap("title", item.title, line => theme.fg("accent", line));
      add("context", 0, theme.fg("dim", fitHints(width, item.status, item.project ?? "Unfiled", itemType[item.kind])));
      const field = (name: string, value: string | null | undefined, link = false) => {
        if (!value?.trim()) return undefined;
        add(name, -2, "");
        add(name, -1, theme.fg("muted", name));
        const start = lines.length;
        wrap(name, value, part => link ? webLink(value, part) : part);
        return { start, end: lines.length };
      };
      const worker = rowFor(item);
      const task = workerTask(item);
      const entry = item.kind === "entry" ? data.entries.get(item.id) : undefined;
      let result: ReturnType<typeof field>;
      if (worker) {
        if (worker.state === "ready") result = field("Ready report", worker.note ?? "Turn finished. Open the chat for the conversation.");
        else field(worker.state === "needs-you" ? "Decision needed" : worker.state === "done" ? "Handback" : "Note", worker.note);
        if (worker.reportNote !== worker.note) field("Last report", worker.reportNote);
        if (worker.decision) field("Last coordinator review", `${worker.decision.state} · ${worker.decision.reason}`);
        if (worker.unreadHandoffs) field("Handoffs", `${worker.unreadHandoffs} unread for this chat`);
        field("Chat", worker.id === self ? "This terminal" : worker.attached
          ? worker.block ? "Live in Rex (may be hidden)" : "Open in another terminal; return there to interact."
          : worker.durable ? "Saved Durable conversation · opening does not start work"
          : worker.path ? "Saved, not running" : "No saved transcript yet");
        field("Task", worker.task ? data.tasks.get(worker.task)?.title : undefined);
        if (!passive) field("Checkout", worker.cwd);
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
      const project = projectFor(item);
      field("Coordinator", project && (data.workers.get(project.coordinator)?.title ?? project.name));
      if (!passive) {
        const updated = worker?.updated ?? task?.updated ?? entry?.updated;
        if (updated !== undefined) field("Updated", new Date(updated).toLocaleString());
        if (item.kind !== "project") field("ID", item.id);
      }
      return { lines, result, anchors };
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
        const compact = width < 58 || height < 12;
        const short = height < 8;
        const indent = width >= 60 ? "  " : "";
        const inner = Math.max(1, width - indent.length);
        const keys = (...parts: (string | false | undefined)[]) => fitHints(inner, ...parts);
        const detail = activeDetail();
        const item = activeItem();
        const worker = rowFor(item);
        const linked = detail && !popup ? linksFor(detail.ref) : [];
        const scopeLabel = archived ? scope ? `${scope} (archived)` : "Archived projects" : scope ?? "All projects";
        const title = width < 30 ? scopeLabel : `Projects / ${scopeLabel}`;
        const filterLabel = filters[tab][filter - 1];
        const activeQuery = singleLine(search.getValue());
        const refined = Boolean(filterLabel || activeQuery);
        const status = refreshError ?? feedback;
        const header = [theme.fg("accent", refreshError ? `Stale · ${title}` : title)];
        const footer: string[] = [];
        const back = nav.label("cancel", detail || popup ? "Back" : scope && fromAll ? "All projects" : "Close");
        const actions = actionsKey && shortcut(actionsKey, "Actions");
        const helpKey = shortcut("?", "Keys");
        const scopeKey = nav.label("tab", "Scope");
        const create = !archived && !readOnly && shortcut("shift+n", "New project");
        const open = openLabel(worker);
        const verb = item?.kind === "project" ? "Drill in" : open || (worker ? "Read chat" : item?.kind === "task" ? "Read task" : "Read note");
        const primary = item ? (findOrigin ? `Enter ${verb}` : nav.label("confirm", verb))
          : findOrigin ? undefined : refined ? shortcut("0", "Clear filters") : !data.projects.size && create;
        const details = item && item.kind !== "project" && shortcut("space", "Details");
        if (popup) {
          const label = { scope: "Choose project", filter: tab === 0 ? "Filter by queue" : "Filter by status",
            links: "Related work", help: "Keyboard help", actions: "Actions" }[popup];
          header.push(theme.fg("muted", label));
          const options = choices(popup);
          const relatedChat = popup === "links" ? rowFor(options[choiceIndex(options)]?.item) : undefined;
          const relatedOpen = openLabel(relatedChat);
          footer.push(keys(popup !== "help" && options.length > 0 && nav.label("confirm", popup === "links" ? "Details" : "Select"),
            back, relatedOpen && shortcut("o", relatedOpen)));
        } else if (detail) {
          if (!short) header.push(theme.fg("muted", `${itemType[detail.ref.kind]} details`));
          footer.push("", "");
        } else {
          if (!short) header.push(tabs.map((name, i) => theme.fg(i === tab ? "accent" : "dim",
            i === tab ? `[${i + 1} ${name}]` : `${i + 1} ${name}`)).join("  "));
          if (findOrigin) {
            const input = search.render(inner);
            if (short) header.unshift(...input);
            else header.push(...input);
          } else if (activeQuery) header.push(theme.fg("muted", `Find: ${activeQuery}`));
          const quiet = !refined && tab === 0 && !queueCounts.slice(0, 4).some(Boolean) && data.projects.size > 0;
          if (!short || (filterLabel && !findOrigin)) header.push(theme.fg("muted", keys(
            filterLabel ? `${filterLabel} · ${items.length} shown` : quiet ? "No work waiting" : tab === 0 ? shortcut("b", `Needs you ${queueCounts[0] ?? 0}`) : "All statuses",
            tab === 0 && !filterLabel && !quiet && shortcut("r", `To read ${queueCounts[2] ?? 0}`),
            quiet && queueCounts[4] > 0 && `${queueCounts[4]} done`,
            !compact && shortcut("f", "Filter"),
          )));
          footer.push(findOrigin ? keys(primary, "Esc Cancel", "Tab Keep filter") : keys(primary, details, back, !compact && actions, helpKey));
          if (!findOrigin) footer.push(keys(scopeKey, shortcut("/", "Find"), shortcut("f", "Filter"), compact && actions, shortcut("h", "My handoffs")));
        }
        if (status && (!short || !refreshError)) header.push(theme.fg("warning", status));
        // Never spend the last usable rows on decorative chrome.
        const { top, bottom, page: room } = screenLayout(height, header.slice(0, short ? Math.min(2, height - 2) : 6), footer);
        page = room;
        let body: string[];
        renderedReport = undefined;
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
          const { lines, result, anchors } = item ? detailLines(item, Math.min(inner, 110))
            : { lines: ["This item is no longer in the registry."], result: undefined, anchors: [] };
          maxScroll = Math.max(0, lines.length - page);
          const anchor = detail.anchor;
          const mapped = anchor ? anchors.findLastIndex(a => a.field === anchor.field && a.offset <= anchor.offset) : -1;
          detail.scroll = clamp(mapped < 0 ? detail.scroll : mapped, maxScroll);
          detail.anchor = anchors[detail.scroll];
          body = lines.slice(detail.scroll, detail.scroll + page);
          if (maxScroll && top.length > 1) top[1] += theme.fg("dim", ` · ${detail.scroll + 1}–${detail.scroll + body.length}/${lines.length}`);
          const reportVisible = worker && result && result.start < detail.scroll + page && result.end > detail.scroll;
          if (bottom.length) {
            const mark = reportVisible && shortcut("a", "Mark seen");
            if (worker && mark && inner >= mark.length) renderedReport = { worker, width, height };
            bottom[0] = keys(mark, back, open && shortcut("o", open), nav.move && `${nav.move} Scroll`);
            if (bottom.length > 1) bottom[1] = keys(linked.length > 0 && shortcut("l", `Related (${linked.length})`),
              actions, helpKey, shortcut("h", "My handoffs"));
          }
        } else if (items.length) {
          const inspector = width >= 100 && height >= 25 && !findOrigin && item;
          const right = inspector ? Math.min(50, Math.floor(inner * 0.39)) : 0;
          const left = right ? inner - right - 3 : inner;
          const window = sectionWindow(items, cursor, windowAnchor, room);
          windowAnchor = window.anchor;
          body = [];
          for (let i = window.start; i < window.end; i++) {
            const record = items[i];
            if (room > 1 && record.queue && (i === window.start || record.queue !== items[i - 1].queue)) {
              const section = inboxSections.findIndex(s => s.key === record.queue);
              body.push(theme.fg("muted", fit(`${inboxSections[section].label} (${queueCounts[section]})`, left)));
            }
            const row = rowFor(record);
            const selected = itemKey(record) === cursor;
            body.push(theme.fg(selected ? "accent" : "text", listRow(record, selected, left, !scope, row?.id === self, row?.unreadHandoffs ?? 0)));
          }
          // Page keys move by records, not by the number of painted headings.
          page = Math.max(1, window.end - window.start);
          if (bottom.length > 1 && window.end - window.start < items.length) {
            bottom[1] = keys(`${window.start + 1}–${window.end} of ${items.length}`, nav.move && `${nav.move} More`, bottom[1]);
          }
          if (inspector) {
            const preview = [theme.fg("muted", fitHints(right, "Inspector", shortcut("space", "Details"))), "", ...detailLines(inspector, right, true).lines];
            body = Array.from({ length: room }, (_, i) => `${fit(body[i] ?? "", left, true)} ${theme.fg("dim", "│")} ${fit(preview[i] ?? "", right)}`);
          }
        } else {
          const empty = refreshError ? "No current snapshot." : refined || findOrigin ? "No matching records."
            : !data.projects.size ? archived ? "No archived projects." : "No active projects."
            : tab === 0 ? "Nothing waiting in this scope." : tab === 1 ? "No tasks yet." : "No Library notes yet.";
          body = [empty];
        }
        // Fill the viewport rectangle so old transcript lines don't show through.
        return fillScreen(top, body, bottom.map(line => theme.fg("dim", line)), width, room, indent);
      },
    };
  }, fullScreen);
}
