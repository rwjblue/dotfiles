import { boardSelection, groupBoard, stateLabels } from "/board-view.mjs";

const byId = (id) => document.getElementById(id);
const ui = Object.fromEntries(["tabs", "view", "overview", "list-title", "summary", "scope", "search", "search-label",
  "matches", "inbox", "detail", "connection", "warning", "reset"].map((id) => [id, byId(id)]));
const key = location.hash.slice(1);
const params = new URLSearchParams(location.search);
const views = {
  overview: { item: "chat", plural: "chats", title: "Chat inbox", placeholder: "Search chats, notes, or checkouts" },
  tasks: { item: "task", plural: "tasks", title: "Tasks", placeholder: "Search tasks, owners, or outcomes" },
  library: { item: "entry", plural: "entries", title: "Library entries", placeholder: "Search entries, kinds, or text" },
};
const taskLabels = { blocked: "Blocked", "in-flight": "In flight", planned: "Planned", done: "Done" };
const kindLabels = { summary: "Summary", position: "Position", design: "Design" };
const entryLabels = { draft: "Draft", accepted: "Accepted", superseded: "Superseded" };
const statusColors = { blocked: "interrupted", "in-flight": "active", planned: "quiet", done: "done",
  draft: "attention", accepted: "done", superseded: "quiet" };
const filters = Object.fromEntries(Object.keys(views).map((name) => [name, { query: "", section: "", selected: undefined }]));
const collapsed = new Set(["done", "quiet"]);
const date = new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short" });
let view = "overview";
let rows = [], tasks = [], library = [], projects = [];
let workers = new Map(), entries = new Map(), tasksById = new Map(), rowsById = new Map();
let visible = [];
let lastPayload, lastProjects;
let revision = 0;
let pending = false;

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}
function button(className, text, activate, focusKey) {
  const node = el("button", className, text);
  node.type = "button";
  node.dataset.focusKey = focusKey;
  node.addEventListener("click", activate);
  return node;
}
// Keep unchanged controls and readable content in place across polls.
function replace(container, nodes) {
  const before = container.childNodes;
  if (before.length === nodes.length && nodes.every((node, index) => node.isEqualNode(before[index]))) return;
  container.replaceChildren(...nodes);
}
function setText(node, text) {
  if (node.textContent !== text) node.textContent = text;
}
function warning(text = "") {
  setText(ui.warning, text);
  ui.warning.hidden = !text;
}
function setConnection(text) {
  setText(ui.connection, text);
  ui.connection.classList.toggle("live", text === "Live · local");
}
function indexByTask(items) {
  const index = new Map();
  for (const item of items) {
    if (!item.task) continue;
    if (!index.has(item.task)) index.set(item.task, []);
    index.get(item.task).push(item);
  }
  return index;
}
function loadBoard(board) {
  rows = board.rows;
  library = [...(board.library ?? [])].sort((a, b) => b.updated - a.updated || a.id.localeCompare(b.id));
  projects = [...(board.projects ?? [])].sort((a, b) => a.name.localeCompare(b.name));
  workers = indexByTask(rows);
  entries = indexByTask(library);
  tasks = [...(board.tasks ?? [])].map((task) => {
    const needsYou = (workers.get(task.id) ?? []).filter((row) => row.reportState === "needs-you");
    return { ...task, needsYou, effective: task.status !== "done" && needsYou.length ? "blocked" : task.status };
  });
  const order = Object.keys(taskLabels);
  tasks.sort((a, b) => order.indexOf(a.effective) - order.indexOf(b.effective) || b.updated - a.updated || a.id.localeCompare(b.id));
  tasksById = new Map(tasks.map((task) => [task.id, task]));
  rowsById = new Map(rows.map((row) => [row.id, row]));
  setProjects(params.get("project") ?? board.project);
}
function setProjects(initialProject) {
  const next = JSON.stringify(projects.map(({ name, archivedAt }) => [name, archivedAt]));
  if (next === lastProjects) return;
  const value = lastProjects === undefined ? initialProject : ui.scope.value;
  lastProjects = next;
  const active = new Option("Active projects", "");
  const archived = el("optgroup");
  archived.label = "Archived projects";
  const options = [];
  for (const { name, archivedAt } of projects) {
    const option = new Option(archivedAt == null ? name : `${name} (archived)`, name);
    if (archivedAt == null) options.push(option);
    else archived.append(option);
  }
  ui.scope.replaceChildren(active, ...options, ...(archived.children.length ? [archived] : []));
  ui.scope.value = projects.some(({ name }) => name === value) ? value : "";
}
function projectInScope(project) {
  const scope = ui.scope.value;
  return scope ? project === scope : projects.some(({ name, archivedAt }) => name === project && archivedAt == null);
}
function groups() {
  return groupBoard(rows.filter((row) => projectInScope(row.project)), { query: filters.overview.query });
}
function setView(next) {
  if (next === view) return;
  byId(`panel-${view}`).hidden = true;
  view = next;
  const panel = byId(`panel-${view}`);
  panel.append(ui.view);
  panel.hidden = false;
  for (const tab of ui.tabs.children) {
    const active = tab.id === `tab-${view}`;
    tab.tabIndex = active ? 0 : -1;
    tab.setAttribute("aria-selected", String(active));
  }
  visible = [];
}
function openRecord(next, record) {
  if (!projectInScope(record.project)) {
    ui.scope.value = record.project ?? "";
    clearSections();
  }
  setView(next);
  Object.assign(filters[view], { query: "", section: "", selected: record.id });
  render();
  focusDetail();
}
function focusDetail() {
  (ui.detail.querySelector("h2") ?? ui["list-title"]).focus();
}
function choose(id, fromCard = false) {
  filters[view].selected = id;
  render();
  if (fromCard && matchMedia("(max-width: 800px)").matches) focusDetail();
}
function short(id) { return id.slice(0, 8); }
function quantity(count, noun, plural = `${noun}s`) { return `${count} ${count === 1 ? noun : plural}`; }
function render() {
  const active = document.activeElement;
  const focusKey = active?.dataset.focusKey;
  const wasDetail = ui.detail.contains(active);
  const wasInList = ui.inbox.contains(active);
  const { item, plural, title, placeholder } = views[view];
  const state = filters[view];
  const index = visible.findIndex((record) => record.id === state.selected);
  setText(ui["list-title"], title);
  ui.summary.hidden = view === "library" || lastPayload === undefined;
  ui.summary.classList.toggle("tasks", view === "tasks");
  ui.summary.setAttribute("aria-label", `Filter ${plural} by status`);
  ui.overview.hidden = view !== "overview" || lastPayload === undefined;
  setText(ui["search-label"], `Search ${plural}`);
  ui.search.placeholder = placeholder;
  if (ui.search.value !== state.query) ui.search.value = state.query;
  ui.reset.hidden = !(state.section || state.query);
  ui.overview.hidden = view !== "overview" || lastPayload === undefined;
  ui.summary.hidden = view === "library" || lastPayload === undefined;
  if (lastPayload === undefined) {
    replace(ui.inbox, [el("p", "empty", "Waiting for the local registry…")]);
    renderDetail();
    return;
  }

  let model;
  if (view === "overview") {
    renderOverview();
    model = inboxModel();
  } else model = catalogModel();
  visible = model.visible;
  state.selected = boardSelection(visible, state.selected, index);
  setText(ui.matches, model.matches === model.total ? quantity(model.total, item, plural) : `${model.matches} of ${model.total} ${plural}`);
  const list = model.panels();
  replace(ui.inbox, list.length ? list : [el("p", "empty", model.total
    ? `No ${plural} match these filters.`
    : { chat: "No chats in this scope. Start Pi with Projects loaded to track a chat.",
      task: "No tasks in this scope yet.", entry: "No library entries in this scope yet." }[item])]);
  renderDetail(visible.find(({ id }) => id === state.selected));

  if (!active || active === document.body || (active.isConnected && !(active === ui.reset && ui.reset.hidden))) return;
  const current = focusKey && [...ui.view.querySelectorAll("[data-focus-key]")]
    .find((node) => node.dataset.focusKey === focusKey);
  const fallback = wasDetail ? ui.detail.querySelector("h2") ?? ui["list-title"]
    : wasInList ? ui.inbox.querySelector('.chat[aria-pressed="true"]') ?? ui.inbox : ui.scope;
  (active === ui.reset ? ui.search : current ?? fallback).focus({ preventScroll: true });
}
function stat(label, total, color, selected, onClick, id) {
  const chip = button(`stat ${color}`, undefined, onClick, id);
  if (selected !== undefined) chip.setAttribute("aria-pressed", String(selected));
  chip.append(el("span", "stat-label", label), el("strong", "", total));
  return chip;
}
function filter(section) {
  const state = filters[view];
  state.section = state.section === section ? "" : section;
  render();
}
function showTasks(status) {
  setView("tasks");
  Object.assign(filters.tasks, { query: "", section: status });
  render();
  ui["list-title"].focus();
}
function taskStats(scopedTasks, overview = false) {
  const totals = Object.fromEntries(Object.keys(taskLabels).map((status) => [status, 0]));
  for (const task of scopedTasks) totals[task.effective]++;
  return Object.entries(taskLabels).map(([status, label]) => stat(label, totals[status], statusColors[status],
    overview ? undefined : filters.tasks.section === status, () => overview ? showTasks(status) : filter(status),
    `${overview ? "overview" : "tasks"}:stat:${status}`));
}
function clearSections() {
  for (const state of Object.values(filters)) state.section = "";
}
function projectDrill(name) {
  ui.scope.value = name;
  clearSections();
  filters.overview.query = "";
  render();
  byId("projects-title").focus();
}
function renderOverview() {
  const scoped = tasks.filter((task) => projectInScope(task.project));
  const counts = el("div", "task-summary");
  counts.setAttribute("role", "group");
  counts.setAttribute("aria-labelledby", "task-counts-title");
  counts.append(...taskStats(scoped, true));
  const blocked = scoped.filter(({ effective }) => effective === "blocked");
  const blockers = el("section", "overview-panel blockers");
  blockers.append(el("h2", "", "Task blockers"));
  if (blocked.length) {
    const list = el("ul", "overview-list");
    for (const task of blocked.slice(0, 3)) {
      const item = el("li");
      const link = button("overview-link", undefined, () => openRecord("tasks", task), `blocker:${task.id}`);
      link.append(el("strong", "", task.title), el("span", "", `${task.project} · ${task.needsYou.length
        ? `${quantity(task.needsYou.length, "worker")} ${task.needsYou.length === 1 ? "needs" : "need"} you`
        : "Blocked"}`));
      if (task.nextAction) link.append(el("span", "preview", task.nextAction));
      item.append(link);
      list.append(item);
    }
    blockers.append(list);
    if (blocked.length > 3) blockers.append(button("text-link", `View all ${blocked.length} blockers`,
      () => showTasks("blocked"), "blockers:all"));
  } else blockers.append(el("p", "muted", "No blocked tasks in this scope."));

  const directory = el("section", "overview-panel");
  const scope = ui.scope.value;
  const current = projects.find(({ name }) => name === scope);
  const title = el("h2", "", scope ? `${scope}${current?.archivedAt != null ? " (archived)" : ""}` : "Active projects");
  title.id = "projects-title";
  title.tabIndex = -1;
  title.dataset.focusKey = "projects-title";
  directory.append(title);
  if (scope) {
    const coordinator = rowsById.get(current?.coordinator);
    if (coordinator) directory.append(recordLink("overview", coordinator, "project-coordinator", "Coordinator"));
    directory.append(button("text-link", "Browse active projects", () => projectDrill(""), "projects:all"));
  } else if (projects.some(({ archivedAt }) => archivedAt == null)) {
    const list = el("ul", "overview-list project-list");
    for (const { name, archivedAt } of projects) {
      if (archivedAt != null) continue;
      const projectTasks = scoped.filter((task) => task.project === name);
      const count = projectTasks.filter(({ effective }) => effective === "blocked").length;
      const li = el("li");
      const link = button("overview-link", undefined, () => projectDrill(name), `project:${name}`);
      link.append(el("strong", "", name), el("span", count ? "blocked-text" : "",
        `${quantity(projectTasks.length, "task")}${count ? ` · ${count} blocked` : ""}`));
      li.append(link);
      list.append(li);
    }
    directory.append(list);
  } else directory.append(el("p", "muted", "No active projects. Start one with /project new in Pi."));
  const panels = el("div", "overview-grid");
  panels.append(blockers, directory);
  const countTitle = el("h2", "list-title", "Task counts");
  countTitle.id = "task-counts-title";
  const scrollTop = ui.overview.querySelector(".project-list")?.scrollTop;
  replace(ui.overview, [panels, countTitle, counts]);
  const projectList = ui.overview.querySelector(".project-list");
  if (projectList && scrollTop) projectList.scrollTop = scrollTop;
}
function inboxModel() {
  const state = filters.overview;
  const model = groups();
  const filtered = state.section ? model.filter((group) => group.key === state.section) : model;
  const filtering = Boolean(state.section || state.query.trim());
  const expanded = new Set(filtered.filter(({ key, rows }) =>
    filtering || !collapsed.has(key) || rows.some((row) => row.id === state.selected)).map(({ key }) => key));
  replace(ui.summary, model.map((group) => stat(group.label, group.total, group.key, state.section === group.key,
    () => filter(group.key), `overview:stat:${group.key}`)));
  return {
    visible: filtered.flatMap((group) => expanded.has(group.key) ? group.rows : []),
    matches: filtered.reduce((sum, group) => sum + group.rows.length, 0),
    total: model.reduce((sum, group) => sum + group.total, 0),
    panels: () => filtered.filter((group) => group.rows.length).map((group) => {
      const open = expanded.has(group.key);
      const { panel, heading, list } = bucket(group.key, group.label, group.rows.length);
      if (!filtering && (group.key === "quiet" || group.key === "done")) {
        const reveal = button("disclosure", open ? "Collapse" : "Show chats", () => {
          if (open) {
            collapsed.add(group.key);
            if (groups().find(({ key }) => key === group.key)?.rows.some((row) => row.id === state.selected)) state.selected = undefined;
          } else collapsed.delete(group.key);
          render();
        }, `disclosure:${group.key}`);
        reveal.setAttribute("aria-expanded", String(open));
        reveal.setAttribute("aria-controls", list.id);
        reveal.setAttribute("aria-label", `${open ? "Collapse" : "Show"} ${group.label} chats`);
        heading.append(reveal);
      }
      list.hidden = !open;
      if (open) for (const row of group.rows) {
        const badges = [el("span", "tag", row.project ?? "Unfiled")];
        if (row.project && !row.parent) badges.push(el("span", "role", "Coordinator"));
        if (row.unreadHandoffs) badges.push(el("span", "tag", quantity(row.unreadHandoffs, "new handoff")));
        if (group.key === "active") badges.push(el("span", "role", stateLabels[row.state]));
        list.append(card(row, badges, row.note));
      }
      return panel;
    }),
  };
}
function catalogModel() {
  const isTasks = view === "tasks";
  const state = filters[view];
  const scoped = (isTasks ? tasks : library).filter((item) => projectInScope(item.project));
  const terms = state.query.toLowerCase().trim().split(/\s+/).filter(Boolean);
  const matches = scoped.filter((item) => {
    if (isTasks && state.section && item.effective !== state.section) return false;
    if (!terms.length) return true;
    const metadata = isTasks
      ? [item.outcome, item.owner, item.status, taskLabels[item.effective], item.nextAction, item.verification]
      : [item.kind, item.status, item.body, item.source];
    const haystack = [item.title, item.project, item.id, ...metadata].join(" ").toLowerCase();
    return terms.every((term) => haystack.includes(term));
  });
  replace(ui.summary, isTasks ? taskStats(scoped) : []);
  return { visible: matches, matches: matches.length, total: scoped.length, panels: () => {
    if (!matches.length) return [];
    const { panel, list } = bucket(view, isTasks ? "Task queue" : "Recent entries", matches.length);
    for (const item of matches) {
      const status = isTasks ? item.effective : item.status;
      const badges = [el("span", "tag", item.project), el("span", "tag record-id", short(item.id))];
      if (!isTasks) badges.push(el("span", "role", kindLabels[item.kind]));
      badges.push(el("span", `role status-text ${statusColors[status]}`, (isTasks ? taskLabels : entryLabels)[status]));
      if (isTasks && item.owner) badges.push(el("span", "role", item.owner));
      list.append(card(item, badges, isTasks ? item.nextAction || item.outcome : item.body));
    }
    return [panel];
  } };
}
function bucket(id, title, count) {
  const panel = el("section", `bucket ${id}`);
  const heading = el("h3", "bucket-heading", title);
  heading.id = `section-${id}`;
  heading.append(el("span", "count", count));
  panel.setAttribute("aria-labelledby", heading.id);
  const list = el("ul");
  list.id = `items-${id}`;
  panel.append(heading, list);
  return { panel, heading, list };
}
function card(record, badges, preview) {
  const item = el("li");
  const control = button("chat", undefined, () => choose(record.id, true), `${view}:card:${record.id}`);
  control.setAttribute("aria-pressed", String(record.id === filters[view].selected));
  control.setAttribute("aria-controls", "detail");
  const meta = el("span", "chat-meta");
  meta.append(...badges);
  control.append(el("span", "chat-title", record.title), meta);
  if (preview) control.append(el("span", "preview", preview));
  item.append(control);
  return item;
}
function properties(fields) {
  const list = el("dl", "properties");
  for (const [label, value] of fields) {
    const detail = el("dd");
    detail.append(value ?? "—");
    list.append(el("dt", "", label), detail);
  }
  return list;
}
function recordLink(next, record, origin, prefix) {
  const label = `${prefix ? `${prefix}: ` : ""}${record.title} · ${short(record.id)}`;
  return button("text-link", label, () => {
    const current = next === "overview" ? rowsById.get(record.id)
      : next === "tasks" ? tasksById.get(record.id) : library.find(({ id }) => id === record.id);
    if (current) openRecord(next, current);
  }, `${origin}:${next}:${record.id}`);
}
function related(title, next, records, prefix = () => undefined) {
  if (!records.length) return [];
  const list = el("ul", "related");
  for (const record of records) {
    const item = el("li");
    item.append(recordLink(next, record, title, prefix(record)));
    list.append(item);
  }
  return [el("h3", "detail-label", title), list];
}
function workerLinks(taskId, exclude) {
  return related("Linked workers", "overview", (workers.get(taskId) ?? []).filter(({ id }) => id !== exclude),
    (row) => row.reportState === "needs-you" ? "Needs you" : undefined);
}
function detailField(label, text) {
  return [el("h3", "detail-label", label), el("p", "long-text", text || "Not recorded")];
}
function renderDetail(record) {
  const { item } = views[view];
  const content = [el("p", "eyebrow", `${item.toUpperCase()} DETAIL`)];
  if (!record) {
    replace(ui.detail, [...content, el("p", "empty", `Select ${item === "entry" ? "an" : "a"} ${item} to see details.`)]);
    return;
  }
  const heading = el("h2", "", record.title);
  heading.tabIndex = -1;
  heading.dataset.focusKey = "detail-title";
  content.push(heading);
  if (view === "overview") content.push(...chatDetail(record));
  else if (view === "tasks") content.push(...taskDetail(record));
  else content.push(...entryDetail(record));
  replace(ui.detail, content);
}
function chatDetail(row) {
  const group = groupBoard([row]).find(({ total }) => total);
  const content = [el("p", `status ${group?.key ?? ""}`, stateLabels[row.state])];
  if (row.note) content.push(el("p", "note", row.note));
  if (row.reportNote && row.reportNote !== row.note) content.push(...detailField("Last worker report", row.reportNote));
  content.push(properties([
    ["Project", row.project ?? "Unfiled"],
    ["Chat", row.project && !row.parent ? "Coordinator" : row.mode === "read-only" ? "Read-only worker" : "Pi session"],
    ["ID", short(row.id)], ["Attachment", row.attached ? "Open in Pi" : "Closed"],
    ["Checkout", row.cwd], ["Updated", date.format(row.updated)],
  ]));
  if (row.state === "ready") {
    const seen = button("action", pending ? "Marking seen…" : "Mark seen", () => markSeen(row), "seen");
    seen.setAttribute("aria-disabled", String(pending));
    seen.dataset.reportVersion = `${row.id}:${row.updated}:${row.reportId}`;
    content.push(seen);
  }
  content.push(el("p", "hint", row.unreadHandoffs
    ? "Open this chat in Pi and use /project inbox to read its handoffs."
    : "Use /projects in Pi to open this chat."));
  const task = tasksById.get(row.task);
  if (task) content.push(...related("Linked task", "tasks", [task]));
  if (row.task) content.push(...related("Library entries", "library", entries.get(row.task) ?? []));
  return content;
}
function taskDetail(task) {
  const content = [el("p", `status ${statusColors[task.effective]}`, taskLabels[task.effective])];
  if (task.needsYou.length) {
    const count = task.needsYou.length;
    content.push(el("p", "blocker-note", `${quantity(count, "linked worker")} ${count === 1 ? "needs" : "need"} you.${task.status !== "blocked"
      ? ` Recorded status: ${taskLabels[task.status]}.` : ""}`));
  }
  content.push(properties([["Project", task.project], ["ID", short(task.id)], ["Owner", task.owner], ["Updated", date.format(task.updated)]]),
    ...detailField("Outcome", task.outcome), ...detailField("Next action", task.nextAction),
    ...detailField("Verification", task.verification), ...workerLinks(task.id),
    ...related("Library entries", "library", entries.get(task.id) ?? []));
  return content;
}
function sourceLabel(source) {
  if (!source) return null;
  try {
    const url = new URL(source);
    if (url.protocol === "https:" || url.protocol === "http:") {
      const link = el("a", "text-link", source);
      link.href = url.href;
      link.target = "_blank";
      link.rel = "noopener noreferrer";
      link.setAttribute("aria-label", `${source} (opens in a new tab)`);
      link.dataset.focusKey = "entry-source";
      return link;
    }
  } catch { /* Repository paths are plain text. */ }
  return source;
}
function entryDetail(entry) {
  const task = tasksById.get(entry.task);
  return [el("p", `status ${statusColors[entry.status]}`, `${kindLabels[entry.kind]} · ${entryLabels[entry.status]}`),
    properties([["Project", entry.project], ["ID", short(entry.id)], ["Updated", date.format(entry.updated)],
      ["Source", sourceLabel(entry.source)]]),
    ...detailField("Entry", entry.body), ...related("Linked task", "tasks", task ? [task] : []), ...workerLinks(entry.task)];
}

async function fetchBoard() {
  if (!key) { setConnection("Private board"); warning("Open the full dashboard link printed by Pi Projects."); return; }
  const request = ++revision;
  try {
    const response = await fetch("/api/board", {
      headers: { Authorization: `Bearer ${key}` }, signal: AbortSignal.timeout(5000),
    });
    if (request !== revision) return;
    if (response.status === 401) {
      setConnection("Link expired"); warning("Open the new dashboard link printed by Pi Projects."); return;
    }
    if (!response.ok) throw new Error("Board unavailable");
    const payload = await response.text();
    if (request !== revision) return;
    if (payload !== lastPayload) {
      loadBoard(JSON.parse(payload));
      lastPayload = payload;
      render();
    }
    setConnection("Live · local");
  } catch {
    if (request === revision) setConnection("Offline · retrying");
  }
}
async function markSeen(row) {
  if (pending || !key || row?.state !== "ready") return;
  pending = true;
  revision++; // A pre-ack poll must not replace the newer board.
  render();
  try {
    const response = await fetch("/api/seen", {
      method: "POST",
      signal: AbortSignal.timeout(5000),
      headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
      body: JSON.stringify({ id: row.id, updated: row.updated, reportId: row.reportId }),
    });
    if (response.status === 409) warning("This chat changed. Review the latest result before marking it seen.");
    else if (!response.ok) warning("Couldn't mark this result seen. Check the local dashboard is still running.");
    else warning();
    await fetchBoard();
  } catch { warning("Couldn't reach the local dashboard."); }
  finally { pending = false; render(); }
}

for (const tab of ui.tabs.children) tab.addEventListener("click", () => {
  setView(tab.id.slice(4));
  render();
});
ui.tabs.addEventListener("keydown", (event) => {
  const tabs = [...ui.tabs.children];
  const index = tabs.indexOf(event.target);
  if (index < 0 || event.altKey || event.ctrlKey || event.metaKey) return;
  const next = { ArrowLeft: (index + tabs.length - 1) % tabs.length, ArrowRight: (index + 1) % tabs.length,
    Home: 0, End: tabs.length - 1 }[event.key];
  if (next === undefined) return;
  event.preventDefault();
  tabs[next].click();
  tabs[next].focus();
});
ui.reset.addEventListener("click", () => {
  Object.assign(filters[view], { section: "", query: "" });
  render();
  ui.search.focus();
});
ui.search.addEventListener("input", () => { filters[view].query = ui.search.value; render(); });
ui.scope.addEventListener("change", () => { clearSections(); render(); });
if (params.get("view") === "library") setView("library");
document.addEventListener("keydown", (event) => {
  if (event.metaKey || event.altKey || event.ctrlKey) return;
  if (event.key === "Escape" && event.target === ui.search && ui.search.value) {
    event.preventDefault(); filters[view].query = ""; render(); return;
  }
  if (event.target.matches("input, select, textarea, [contenteditable]")) return;
  if (event.key === "/") {
    event.preventDefault(); ui.search.focus(); return;
  }
  if (ui.inbox.contains(event.target) && (event.key === "ArrowDown" || event.key === "ArrowUp")) {
    const index = visible.findIndex(({ id }) => id === filters[view].selected);
    const next = visible[Math.max(0, Math.min(visible.length - 1, index + (event.key === "ArrowDown" ? 1 : -1)))];
    if (!next) return;
    event.preventDefault();
    choose(next.id);
    ui.inbox.querySelector('.chat[aria-pressed="true"]')?.focus();
  }
});
let poll;
let polling = false;
async function tick() {
  clearTimeout(poll);
  if (document.hidden || polling) return;
  polling = true;
  if (!pending) await fetchBoard();
  polling = false;
  if (key && !document.hidden) poll = setTimeout(tick, 1500);
}
document.addEventListener("visibilitychange", tick);
void tick();
