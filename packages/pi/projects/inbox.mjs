/** @param {import("./registry.mjs").Chat[]} rows @param {string} coordinator @param {string[]} receipts */
export function pendingReports(rows, coordinator, receipts) {
  const seen = new Set(receipts);
  return rows
    .filter((r) => r.parent === coordinator && r.reportId && r.reportState && !seen.has(r.reportId))
    .slice(0, 8)
    .map((r) => ({ chat: r.id, title: r.title, state: r.reportState, note: r.reportNote, report: r.reportId }));
}
