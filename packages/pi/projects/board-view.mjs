export const stateLabels = {
  "needs-you": "Needs you", interrupted: "Interrupted", ready: "Ready to read",
  working: "Working", queued: "Queued", idle: "Quiet", done: "Done",
};

export const sections = [
  { key: "attention", label: "Needs you", badge: "?", states: ["needs-you"] },
  { key: "interrupted", label: "Interrupted", badge: "!", states: ["interrupted"] },
  { key: "ready", label: "Ready to read", badge: "R", states: ["ready"] },
  { key: "active", label: "In flight", badge: "W", states: ["working", "queued"] },
  { key: "done", label: "Done", badge: "✓", states: ["done"] },
  { key: "quiet", label: "Quiet", badge: "·", states: ["idle"] },
];

/** Preserve ordering within a section. undefined = all; null = unfiled.
 * @template {{state: string, title: string, project: string | null, note: string | null, cwd: string, unreadHandoffs?: number}} T
 * @param {T[]} rows
 * @param {{project?: string | null, query?: string}} options
 */
export function groupBoard(rows, { project, query = "" } = {}) {
  const terms = query.toLowerCase().trim().split(/\s+/).filter(Boolean);
  const groups = sections.map((section) => ({ ...section, total: 0, rows: /** @type {T[]} */ ([]) }));
  for (const row of rows) {
    if (project !== undefined && row.project !== project) continue;
    // Bring unread messages out of collapsed sections without hiding active work or questions.
    const state = row.unreadHandoffs && (row.state === "idle" || row.state === "done") ? "ready" : row.state;
    const group = groups.find((section) => section.states.includes(state));
    if (!group) continue;
    group.total++;
    if (terms.length) {
      const haystack = [row.title, row.project, row.note, row.cwd].join(" ").toLowerCase();
      if (!terms.every((term) => haystack.includes(term))) continue;
    }
    group.rows.push(row);
  }
  return groups;
}

/** @param {{task: string | null, reportState: string | null}[]} rows */
export function blockedTaskIds(rows) {
  return new Set(rows.filter((row) => row.task && row.reportState === "needs-you").map((row) => row.task));
}

/** Glanceable output for a read-only split. Keep the dashboard as the place to act.
 * @param {import("./registry.mjs").Chat[]} rows
 * @param {import("./work.mjs").Task[]} tasks
 * @param {string | undefined} project
 * @param {number} height
 */
export function sidebarLines(rows, tasks, project, height) {
  const groups = groupBoard(rows);
  const linkedBlockers = blockedTaskIds(rows);
  const blocked = tasks.filter((task) => task.status === "blocked" || (task.status !== "done" && linkedBlockers.has(task.id)));
  const active = tasks.filter((task) => task.status === "in-flight" && !linkedBlockers.has(task.id));
  const extras = [blocked, [], [], active];
  const handoffs = rows.reduce((sum, row) => sum + row.unreadHandoffs, 0);
  const counts = groups.slice(0, 4).map((group, i) => `${group.badge}${group.total + extras[i].length}`);
  if (handoffs) counts.push(`H${handoffs}`);
  const title = `Pi Projects · ${project ?? "All projects"}`;
  const hot = groups.slice(0, 4).flatMap((group, i) => [
    ...group.rows.map((row) => `${group.badge} ${row.title}${row.unreadHandoffs ? ` H${row.unreadHandoffs}` : ""}${!project && row.project ? ` · ${row.project}` : ""}`),
    ...extras[i].map((task) => `${group.badge} ${task.title}${!project ? ` · ${task.project}` : ""} · task`),
  ]);
  const main = [title, counts.join("  "), ...(hot.length ? hot : ["No work needs attention."])];
  const limit = Math.max(1, height);
  return limit < 4 ? main.slice(0, limit) : [...main.slice(0, limit - 1), "/projects · b blockers · r results"];
}

/** Keep the selected chat if it moves; otherwise use the nearest visible slot.
 * @param {{id: string}[]} rows
 * @param {string | undefined} selected
 * @param {number} previousIndex
 */
export function boardSelection(rows, selected, previousIndex) {
  return rows.some((row) => row.id === selected) ? selected
    : rows[Math.min(Math.max(0, previousIndex), rows.length - 1)]?.id;
}
