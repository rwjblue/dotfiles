import { truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import type { Chat } from "./registry.mjs";
import { singleLine } from "./tui-parts.ts";
import type { Snapshot, Task } from "./work.mjs";

export const inboxSections = [
  { key: "attention", label: "Needs you" },
  { key: "interrupted", label: "Interrupted" },
  { key: "ready", label: "Ready to read" },
  { key: "active", label: "In flight" },
  { key: "done", label: "Recently done" },
  { key: "quiet", label: "Quiet chats" },
  { key: "projects", label: "Projects" },
] as const;

type Queue = typeof inboxSections[number]["key"];
export type Ref = { kind: "worker" | "task" | "entry" | "project"; id: string };
export type Item = Ref & { title: string; project: string | null; status: string; queue?: Queue };
export const itemKey = (ref: Ref) => `${ref.kind}:${ref.id}`;
export const itemType = { entry: "Note", worker: "Chat", task: "Task", project: "Project" };

export function inboxQueues(snapshot: Snapshot, scope: string | undefined, query: string,
  taskItem: (task: Task) => Item, workerItem: (row: Chat) => Item) {
  const terms = query.toLowerCase().trim().split(/\s+/).filter(Boolean);
  const matches = (...fields: (string | null | undefined)[]) => {
    const haystack = fields.join(" ").toLowerCase();
    return terms.every(term => haystack.includes(term));
  };
  const scoped = (project: string | null) => project !== null && (scope === undefined || project === scope);
  const queues = inboxSections.map(section => ({ ...section, items: [] as Item[] }));
  const add = (queue: Queue, item: Item) => queues.find(section => section.key === queue)!.items.push({ ...item, queue });
  const waiting = new Set<string>();
  const tasks = new Map(snapshot.tasks.map(task => [task.id, task]));
  for (const row of snapshot.rows) {
    const task = row.task && tasks.get(row.task);
    if (!scoped(row.project) || !matches(row.title, row.project, row.note, row.cwd, row.reportNote, row.id, task ? task.title : null)) continue;
    const { state } = row;
    if (state === "needs-you" && row.task && row.reportState === "needs-you") waiting.add(row.task);
    const hasReport = state === "done" && (row.reportId || row.reportNote);
    const handoffOnly = row.unreadHandoffs && (state === "idle" || state === "done") && !hasReport;
    const queue = state === "needs-you" ? "attention" : state === "interrupted" ? "interrupted"
      : state === "working" || state === "queued" ? "active"
      : state === "ready" || hasReport || handoffOnly ? "ready" : "quiet";
    const item = workerItem(row);
    if (handoffOnly) item.status = "Handoff";
    else if (hasReport) item.status = "Handback";
    add(queue, item);
  }
  for (const task of [...snapshot.tasks].sort((a, b) => b.updated - a.updated)) {
    if (!scoped(task.project) || !matches(task.title, task.project, task.nextAction, task.outcome, task.owner, task.verification, task.id)) continue;
    const item = taskItem(task);
    // A recorded blocked task is its own record. Only hide a derived
    // duplicate when the question causing it is itself in this view.
    if (task.status !== "blocked" && item.status === "blocked" && waiting.has(task.id)) continue;
    if (item.status === "blocked") add("attention", item);
    if (item.status === "in-flight") add("active", item);
    if (item.status === "done") add("done", item);
  }
  for (const project of snapshot.projects) {
    if (scope === undefined && matches(project.name)) add("projects", {
      kind: "project", id: project.name, title: project.name, project: project.name, status: "Project",
    });
  }
  return queues;
}

/** A viewport anchored to a record, not a rendered line. Headings cost a
 * line but aren't selectable; a window never ends with an orphan heading. */
export function sectionWindow(items: Item[], cursor: string | undefined, anchor: string | undefined, height: number) {
  const index = Math.max(0, items.findIndex(item => itemKey(item) === cursor));
  let start = items.findIndex(item => itemKey(item) === anchor);
  start = Math.min(index, Math.max(0, start));
  const costs = items.map((item, i) => 1 + Number(height > 1 && !!item.queue && item.queue !== items[i - 1]?.queue));
  const cost = (i: number) => costs[i] + Number(height > 1 && !!items[i].queue && costs[i] === 1);
  let needed = items.length ? cost(start) : 0;
  for (let i = start + 1; i <= index; i++) needed += costs[i];
  while (needed > height && start < index) {
    needed += cost(start + 1) - costs[start + 1] - cost(start);
    start++;
  }
  let end = start;
  let room = height;
  while (end < items.length) {
    const lines = end === start ? cost(end) : costs[end];
    if (lines > room) break;
    room -= lines;
    end++;
  }
  return { start, end, anchor: items[start] && itemKey(items[start]) };
}

export const fit = (value: string, width: number, pad = false) => truncateToWidth(value, Math.max(0, width), "…", pad);
export function fitHints(width: number, ...parts: (string | false | undefined)[]) {
  let line = "";
  for (const part of parts) {
    if (!part) continue;
    const next = line ? `${line} · ${part}` : part;
    if (visibleWidth(next) <= width) line = next;
    else if (!line) return fit(part, width);
  }
  return line;
}

export function listRow(item: Item, selected: boolean, width: number, showProject: boolean, here: boolean, handoffs: number) {
  const title = `${selected ? "›" : " "} ${singleLine(item.title)}`;
  if (width < 32) return fit(title, width);
  const role = item.kind === "worker" && here ? "Here" : itemType[item.kind];
  const status = item.status.replace("in-flight", "In flight").replace(/^[a-z]/, char => char.toUpperCase());
  const metaWidth = Math.min(24, Math.max(12, Math.floor(width * 0.29)));
  const meta = fitHints(metaWidth, status, handoffs && status !== "Handoff" ? `H${handoffs}` : width >= 62 && role !== status && role);
  const projectWidth = showProject && item.kind !== "project" && width >= 42 ? Math.min(16, Math.floor(width * 0.18)) : 0;
  const labelWidth = width - metaWidth - 2 - (projectWidth ? projectWidth + 2 : 0);
  const project = projectWidth ? `  ${fit(singleLine(item.project ?? ""), projectWidth, true)}` : "";
  return `${fit(title, labelWidth, true)}${project}  ${fit(meta, metaWidth)}`;
}
