import assert from "node:assert/strict";
import { test } from "node:test";
import { boardSelection, groupBoard, sidebarLines } from "./board-view.mjs";

const row = (id, state, project = "release", note = null) =>
  ({ id, title: id, state, project, note, cwd: "/fixtures/server" });

test("decisions and interruptions stay separate from results and ongoing work", () => {
  const rows = [
    row("draft", "idle", null), row("build", "queued"), row("fork", "needs-you"),
    row("shipped", "done"), row("resume", "interrupted"), row("diff", "ready"), row("tests", "working"),
  ];
  assert.deepEqual(groupBoard(rows).map(({ key, rows }) => [key, rows.map(({ id }) => id)]), [
    ["attention", ["fork"]], ["interrupted", ["resume"]], ["ready", ["diff"]],
    ["active", ["build", "tests"]], ["done", ["shipped"]], ["quiet", ["draft"]],
  ]);
  assert.deepEqual(groupBoard(rows, { project: null }).flatMap((group) => group.rows.map((r) => r.id)), ["draft"]);
});

test("unread handoffs surface closed work without hiding a question or changing work state", () => {
  const rows = ["idle", "done", "working", "needs-you"].map((state) => ({ ...row(state, state), unreadHandoffs: 1 }));
  const groups = groupBoard(rows);
  assert.deepEqual(groups.find(({ key }) => key === "ready").rows.map(({ state }) => state), ["idle", "done"]);
  assert.equal(groups.find(({ key }) => key === "attention").total, 1);
  assert.equal(groups.find(({ key }) => key === "active").total, 1);
});

test("search can combine checkout and report terms without changing scope counts", () => {
  const rows = [row("rollout", "needs-you", "release", "Enable preview?"), row("other", "needs-you", "unrelated"),
    row("docs", "needs-you", "release", "Choose wording.")];
  const [group] = groupBoard(rows, { project: "release", query: "server PREVIEW" });
  assert.equal(group.total, 2);
  assert.deepEqual(group.rows.map(({ id }) => id), ["rollout"]);
});

test("a small Rex split prioritizes blockers, including tasks without workers", () => {
  const rows = [row("Old result", "done"), row("Build review", "ready"), row("Staging audit", "needs-you")]
    .map((r) => ({ ...r, unreadHandoffs: 0, task: null, reportState: null }));
  const tasks = [{ id: "task", title: "Pick a release channel", project: "release", status: "blocked" }];
  const lines = sidebarLines(rows, tasks, "release", 5);
  assert.deepEqual(lines, ["Pi Projects · release", "?2  !0  R1  W0", "? Staging audit", "? Pick a release channel · task",
    "/projects · b blockers · r results"]);
  assert.deepEqual(sidebarLines(rows, tasks, "release", 2), lines.slice(0, 2));
});

test("selection survives regrouping and falls back to the nearest row when filtered out", () => {
  const rows = [{ id: "fresh" }, { id: "old" }];
  assert.equal(boardSelection(rows, "old", 0), "old");
  assert.equal(boardSelection(rows, "removed", 1), "old");
  assert.equal(boardSelection(rows, "removed", 7), "old");
  assert.equal(boardSelection([], "removed", 1), undefined);
});
