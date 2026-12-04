import assert from "node:assert/strict";
import test from "node:test";
import { KeybindingsManager, TUI_KEYBINDINGS, stripTerminalSequences, visibleWidth } from "@earendil-works/pi-tui";
import { browseProjects } from "../project-screen.ts";
import { browseHandoffs, confirmHandoff } from "../handoffs-ui.ts";
import { confirmDispatch } from "../dispatch-ui.ts";

const ESC = "\x1b", ENTER = "\r", TAB = "\t", BACKTAB = "\x1b[Z";
const DOWN = "\x1b[B", RIGHT = "\x1b[C", PGDN = "\x1b[6~", END = "\x1b[F";

function terminal(t, { rows = 20, cols = 80, bindings = {} } = {}) {
  const tui = { terminal: { rows, columns: cols }, requestRender() {} };
  const keys = new KeybindingsManager(TUI_KEYBINDINGS, bindings);
  let component, action, closed = false, dispose, options;
  const ctx = {
    mode: "tui", hasUI: true,
    ui: {
      custom(factory, config) {
        options = config;
        assert.equal(options.overlay, true);
        return new Promise((resolve) => {
          component = factory(tui, { fg: (_color, text) => text }, keys, (result) => {
            assert.equal(closed, false, "done called once");
            closed = true;
            action = result;
            resolve(result);
          });
          component.focused = true;
        });
      },
      notify() {},
    },
  };
  t.after(() => dispose?.());
  return {
    ctx, tui,
    onClose: (close) => { dispose = close; },
    close: () => dispose?.(),
    get options() { return options; },
    render() {
      const requested = options.overlayOptions?.width;
      const width = Math.min(tui.terminal.columns, typeof requested === "number" ? requested : Infinity);
      const lines = component.render(width);
      assert.ok(lines.length <= tui.terminal.rows, "frame fits the terminal height");
      assert.ok(lines.every((line) => visibleWidth(line) <= width), "frame fits the terminal width");
      return lines.map((line) => stripTerminalSequences(line).trimEnd()).join("\n");
    },
    input(key) { component.handleInput(key); },
    press(...keys) {
      for (const key of keys) {
        component.handleInput(key);
        if (!closed) this.render();
      }
      return closed ? action : undefined;
    },
    get closed() { return closed; },
  };
}

const chat = (id, title, state, extra = {}) => ({
  id, title, state, updated: 1, project: "release", parent: "coord", cwd: "/checkouts/release",
  attached: true, live: true, block: id, path: "/transcripts/" + id, note: null, reportId: null, reportNote: null,
  reportState: null, task: null, mode: "normal", unreadHandoffs: 0, ...extra,
});
const defaultSnapshot = () => ({
  projects: [{ name: "docs", coordinator: "docs-coord" }, { name: "release", coordinator: "coord" }],
  rows: [
    chat("worker-a", "Staging audit", "needs-you", { note: "Which channel?", reportState: "needs-you", task: "task" }),
    chat("worker-b", "Build review", "ready", { note: "Checks pass", reportId: "report", task: "task" }),
    chat("coord", "Coordinator", "idle", { parent: null }),
    chat("docs-coord", "Support", "idle", { project: "docs", parent: null }),
  ],
  tasks: [{ id: "task", project: "release", title: "Verify rollout", outcome: "Finish safely", status: "in-flight", updated: 1 }],
  library: [{ id: "entry", project: "release", title: "Preview first", body: "Use the preview channel.", kind: "position", status: "accepted", task: "task" }],
});
function board(ui, { snapshot = defaultSnapshot, self = "coord", current = "release", view = {}, seen = () => false, rex = true, archived = false } = {}) {
  void browseProjects(ui.ctx, { snapshot, self, current, view, seen, rex, archived, onClose: ui.onClose });
  return ui.render();
}

test("first-class blocker/result queues and short pane titles", (t) => {
  const ui = terminal(t, { rows: 6, cols: 24 });
  board(ui);
  ui.press("2", "b");
  assert.match(ui.render(), /Staging audit|Verify rollout/);
  assert.doesNotMatch(ui.render(), /Build review/);
  ui.press("r");
  assert.match(ui.render(), /Build review/);
  assert.doesNotMatch(ui.render(), /Staging audit/);
});

test("the coordinator can review the selected exact tool request without opening the worker", t => {
  const ui = terminal(t);
  const snapshot = defaultSnapshot();
  Object.assign(snapshot.rows[0], { durable: true, reportId: "permission-1", note: "Approval required: write",
    decision: { id: "permission-1", state: "escalated", reason: "Unclear destination." } });
  board(ui, { snapshot: () => snapshot });
  ui.press(" ");
  assert.match(ui.render(), /Unclear destination/);
  assert.deepEqual(ui.press("a"), { kind: "decide", id: "worker-a", question: "permission-1" });
});

test("search filters live; arrows and Enter work without a second submit", (t) => {
  const ui = terminal(t);
  const snapshot = defaultSnapshot();
  snapshot.rows[0].title = "Staging review";
  board(ui, { snapshot: () => snapshot });
  ui.press("/", ..."review");
  assert.match(ui.render(), /› .*Staging review/);
  ui.press(DOWN);
  assert.match(ui.render(), /› .*Build review/);
  assert.deepEqual(ui.press(ENTER), { kind: "open", id: "worker-b" });
});

test("Find can type letters remapped to list control keys", (t) => {
  const ui = terminal(t, { bindings: { "tui.select.down": "j", "tui.select.confirm": "v" } });
  board(ui);
  ui.press("/", ..."review");
  assert.match(ui.render(), /Find: review/);
  assert.deepEqual(ui.press(ENTER), { kind: "open", id: "worker-b" });
});

test("search cancel and project drill-in return to the original selection", (t) => {
  const ui = terminal(t);
  board(ui);
  ui.press(END);
  assert.match(ui.render(), /› .*release/);
  ui.press(ENTER);
  assert.match(ui.render(), /Projects \/ release/);
  ui.press(ESC);
  assert.match(ui.render(), /Projects \/ All projects/);
  assert.match(ui.render(), /› .*release/);
  ui.press("/", "a", "u", "d", "i", "t", ESC);
  assert.match(ui.render(), /› .*release/);
  ui.press("s", BACKTAB);
  assert.match(ui.render(), /› .*release/);
});

test("related work can open the selected worker directly", (t) => {
  const ui = terminal(t);
  board(ui);
  ui.press("2", ENTER, "l");
  assert.match(ui.render(), /Staging audit/);
  assert.deepEqual(ui.press("o"), { kind: "open", id: "worker-a" });
});

test("side trips preserve tab, scope, selected record, and detail history", (t) => {
  const view = { scope: "release" };
  const ui = terminal(t);
  board(ui, { view });
  ui.press("3", "/", ..."preview", TAB, ENTER);
  assert.match(ui.render(), /Use the preview channel/);
  assert.deepEqual(ui.press("h"), { kind: "handoffs" });
  const resumed = terminal(t);
  board(resumed, { view });
  assert.match(resumed.render(), /Use the preview channel/);
  resumed.press(ESC);
  assert.match(resumed.render(), /› .*Preview first/);
  assert.match(resumed.render(), /Find: preview/);
});

test("Pi select mappings take priority over project shortcuts", (t) => {
  const ui = terminal(t, { bindings: { "tui.select.down": "n", "tui.select.confirm": "x" } });
  board(ui);
  assert.match(ui.render(), /x Show in Rex/);
  ui.press("n");
  assert.equal(ui.closed, false);
  assert.match(ui.render(), /› .*Build review/);
  assert.deepEqual(ui.press("x"), { kind: "open", id: "worker-b" });
});

test("a live refresh cannot retarget an Enter before its frame is painted", (t) => {
  t.mock.timers.enable({ apis: ["setInterval"] });
  const ui = terminal(t);
  const snapshot = defaultSnapshot();
  board(ui, { snapshot: () => snapshot });
  ui.press("b");
  assert.match(ui.render(), /› .*Staging audit/);
  snapshot.rows.shift();
  t.mock.timers.tick(1500);
  assert.deepEqual(ui.press(ENTER), { kind: "open", id: "worker-a" });
});

test("Projects excludes standalone chats even when they need attention", (t) => {
  const ui = terminal(t);
  const snapshot = defaultSnapshot();
  snapshot.rows.unshift(chat("unfiled", "Standalone", "needs-you", { project: null }));
  board(ui, { snapshot: () => snapshot, self: "worker-b" });
  ui.press("b");
  assert.doesNotMatch(ui.render(), /Standalone|Unfiled/);
  assert.deepEqual(ui.press("g"), { kind: "home", project: "release" });
});

test("the board exposes new project, browser library, and coordinator archive actions", (t) => {
  const create = terminal(t);
  board(create);
  assert.deepEqual(create.press("N"), { kind: "new-project" });
  const library = terminal(t);
  board(library, { view: { scope: "release" } });
  assert.deepEqual(library.press("w"), { kind: "library", project: "release" });
  const all = terminal(t);
  board(all, { view: {} });
  assert.deepEqual(all.press("w"), { kind: "library", project: undefined });
  const close = terminal(t);
  board(close);
  assert.deepEqual(close.press("x"), { kind: "close-project" });
  const archive = terminal(t);
  assert.match(board(archive, { archived: true, view: { scope: "release" } }), /release \(archived\)/);
  archive.press("x", "c", "g");
  assert.equal(archive.closed, false);
});

test("acknowledgement needs actual report text, even in a one-line body", (t) => {
  const ui = terminal(t, { rows: 4 });
  const snapshot = defaultSnapshot();
  snapshot.rows[1].title = "Ready report";
  const seen = [];
  board(ui, { snapshot: () => snapshot, seen: (...args) => (seen.push(args), true) });
  ui.press("r", " ");
  ui.press("a");
  assert.deepEqual(seen, [], "title is not report text");
  assert.doesNotMatch(ui.render(), /a Mark seen/);
  for (let i = 0; i < 8 && !/Checks pass/.test(ui.render()); i++) ui.press(DOWN);
  assert.match(ui.render(), /Checks pass/);
  assert.match(ui.render(), /a Mark seen/);
  ui.press("a");
  assert.deepEqual(seen, [["worker-b", 1, "report"]]);
});

function attentionFixture() {
  const snapshot = defaultSnapshot();
  snapshot.rows.splice(2, 0,
    chat("interrupted", "Mirror stopped", "interrupted"),
    chat("handoff-only", "Inbound review", "idle", { unreadHandoffs: 2 }),
    chat("handback", "Verification evidence", "done", { reportState: "done", reportId: "result", note: "Verified the release." }),
    chat("active", "Build running", "working"));
  snapshot.tasks.push(
    { id: "independent", project: "docs", title: "Choose wording", outcome: "Decide before publishing", status: "blocked", updated: 1 },
    { id: "complete", project: "release", title: "Freeze manifest", outcome: "Ship a stable manifest", status: "done", updated: 2 });
  return snapshot;
}

test("attention queues distinguish a handback, handoff and completed task without a duplicate blocker", (t) => {
  const ui = terminal(t, { cols: 110, rows: 32 });
  const snapshot = attentionFixture();
  const frame = board(ui, { snapshot: () => snapshot });
  assert.match(frame, /Needs you \(2\)[\s\S]*Interrupted \(1\)[\s\S]*Ready to read \(3\)[\s\S]*In flight \(1\)[\s\S]*Recently done \(1\)/);
  assert.match(frame, /Choose wording.*Blocked/);
  assert.match(frame, /Inbound review.*Handoff/);
  assert.match(frame, /Verification evidence.*Handback/);
  assert.match(frame, /Freeze manifest.*Done/);
  assert.match(frame, /Inspector.*Space Details/);
  // The inspector may mention the linked task, but there is no second list row for it.
  assert.doesNotMatch(frame, /Verify rollout[^│]*blocked/i);
  ui.press("b", "/", ..."Finish safely");
  assert.match(ui.render(), /› Verify rollout/);
  ui.press(ESC);
  snapshot.tasks[0].status = "blocked";
  const refreshed = terminal(t);
  assert.match(board(refreshed, { snapshot: () => snapshot }), /Needs you \(3\)/);
});

test("one cursor and a next action survive wide, ordinary, compact and tiny frames", (t) => {
  const ui = terminal(t, { cols: 110, rows: 32 });
  const snapshot = attentionFixture();
  snapshot.rows[1].title = "Review 日本語 e\u0301 👩‍💻 " + "🧑🏽‍🚀".repeat(20) + "\x1b]8;;https://invalid.example\x07secret\x1b]8;;\x07";
  snapshot.rows[1].note = "Exact preview output";
  const seen = [];
  board(ui, { snapshot: () => snapshot, seen: (...args) => (seen.push(args), true) });
  ui.press("r");
  for (const [columns, rows] of [[110, 32], [80, 24], [48, 15], [24, 6], [110, 32]]) {
    Object.assign(ui.tui.terminal, { columns, rows });
    const frame = ui.render();
    assert.equal(frame.split("\n").length, rows);
    assert.equal(frame.match(/›/g)?.length, 1);
    assert.match(frame, /› Review 日本語/);
    assert.doesNotMatch(frame, /https:\/\/invalid/);
    assert.match(frame, /Enter Show in Rex/);
    assert.equal(frame.includes("Inspector"), columns >= 100);
    if (columns >= 42) assert.match(frame, /release\s+Ready to read/);
  }
  ui.press("a");
  assert.deepEqual(seen, [], "passive preview cannot acknowledge a report");
  ui.press(" ");
  assert.match(ui.render(), /Exact preview output/);
  ui.tui.terminal.rows = 6;
  ui.input("a");
  assert.deepEqual(seen, [], "an unpainted resize cannot acknowledge the previous frame");
  ui.press(ESC);
  assert.match(ui.render(), /› Review 日本語/);
  assert.deepEqual(ui.press(ENTER), { kind: "open", id: "worker-b" });
});

test("tiny frames keep the queue heading, row, and actual next action", (t) => {
  const ui = terminal(t, { cols: 24, rows: 6 });
  board(ui);
  ui.press("r");
  assert.equal(ui.render(), ["All projects", "Ready to read · 1 shown", "Ready to read (1)", "› Build review", "", "Enter Show in Rex"].join("\n"));
});

test("empty, quiet, filtered and failed refresh frames are distinct", (t) => {
  t.mock.timers.enable({ apis: ["setInterval"] });
  const empty = terminal(t, { cols: 24, rows: 6 });
  assert.match(board(empty, { snapshot: () => ({ projects: [], rows: [], tasks: [], library: [] }) }), /No active projects\.[\s\S]*Shift\+N New project/);
  assert.doesNotMatch(empty.render(), /Enter/);
  const ui = terminal(t);
  const snapshot = attentionFixture();
  snapshot.rows = snapshot.rows.filter(row => row.id === "coord");
  snapshot.tasks = snapshot.tasks.filter(task => task.status === "done");
  let fail = false;
  board(ui, { snapshot: () => { if (fail) throw new Error("fixture offline"); return snapshot; }, view: { scope: "release" } });
  assert.match(ui.render(), /No work waiting.*1 done/);
  ui.press("/", ..."absent");
  assert.match(ui.render(), /No matching records\.[\s\S]*Esc Cancel/);
  assert.doesNotMatch(ui.render(), /0 Clear filters/, "0 still types into the live Find input");
  ui.press(TAB);
  assert.match(ui.render(), /No matching records\.[\s\S]*0 Clear filters/);
  assert.doesNotMatch(ui.render(), /Enter/);
  ui.press("0");
  fail = true;
  t.mock.timers.tick(1500);
  assert.match(ui.render(), /Stale[\s\S]*› .*Freeze manifest/);
  assert.doesNotMatch(ui.render(), /No current snapshot/);
});

test("Actions uses an unclaimed key and selects the same eligible action as its direct shortcut", (t) => {
  const ui = terminal(t, { bindings: { "tui.select.down": "m" } });
  assert.match(board(ui), /Shift\+M Actions/);
  ui.press("M");
  assert.match(ui.render(), /Actions[\s\S]*x\s+Archive project: release/);
  ui.press(END);
  assert.deepEqual(ui.press(ENTER), { kind: "close-project" });
  const archived = terminal(t);
  board(archived, { archived: true });
  archived.press("m");
  assert.doesNotMatch(archived.render(), /Archive project: release|New worker|Park worker/);
});

test("a selected record stays put through regrouping, and mid-queue viewports retain the heading", (t) => {
  t.mock.timers.enable({ apis: ["setInterval"] });
  const ui = terminal(t, { cols: 48, rows: 10 });
  const snapshot = defaultSnapshot();
  snapshot.rows.push(...Array.from({ length: 10 }, (_, i) => chat(`record-${i}`, `Result ${i}`, "ready")));
  board(ui, { snapshot: () => snapshot, view: { scope: "release" } });
  ui.press("r", END);
  const atEnd = ui.render();
  assert.match(atEnd, /Ready to read \(11\)[\s\S]*› .*Result 9/);
  // Leave the queue filter, then allow a refresh to move the selected record.
  ui.press("f", "\x1b[H", ENTER);
  snapshot.rows.at(-1).state = "working";
  t.mock.timers.tick(1500);
  assert.match(ui.render(), /In flight \(1\)[\s\S]*› .*Result 9/);
  assert.deepEqual(ui.press(ENTER), { kind: "open", id: "record-9" });
});

const handoff = {
  id: "message-a", senderTitle: "Release", senderProject: "release", recipientTitle: "Docs",
  read: null, sentAt: 1, note: "Top line\n" + Array(30).fill("Middle line").join("\n") + "\nLast line",
};

test("handoff reading and reply use Pi navigation and preserve the message", (t) => {
  const ui = terminal(t, { rows: 6, bindings: { "tui.select.confirm": "x", "tui.select.pageDown": "d" } });
  const marked = [], view = {};
  const options = { view, chatTitle: "Docs", canReply: true, page: () => ({ rows: [handoff], older: null }),
    markRead: (id) => marked.push(id) };
  void browseHandoffs(ui.ctx, { ...options, onClose: ui.onClose });
  assert.match(ui.render(), /Inbox/);
  ui.press("x", "d");
  assert.deepEqual(marked, [handoff.id]);
  assert.doesNotMatch(ui.render(), /Top line/);
  ui.press(END);
  assert.match(ui.render(), /Last line/);
  assert.equal(ui.press("r").id, handoff.id);
  const resumed = terminal(t);
  void browseHandoffs(resumed.ctx, { ...options, onClose: resumed.onClose });
  assert.match(resumed.render(), /Last line/);
});

test("short inbox shows how to reach older and newer pages", (t) => {
  const ui = terminal(t, { rows: 6, cols: 24 });
  const older = { ...handoff, id: "older" };
  void browseHandoffs(ui.ctx, { view: {}, chatTitle: "Docs", canReply: false, onClose: ui.onClose,
    page: (_sent, before) => before === null ? { rows: [handoff], older: 42 } : { rows: [older], older: null },
    markRead() {} });
  assert.match(ui.render(), /Page 1 →/);
  ui.press(RIGHT);
  assert.match(ui.render(), /Page 2 ←/);
});

const dispatch = {
  project: "release", task: "task-1", title: "Verify rollout", cwd: "/checkouts/verified rollout",
  briefs: [
    { title: "Implement", brief: "Start of exact brief\n" + "Long detail for inspection\n".repeat(30) + "FINAL EVIDENCE" },
    { title: "Test", brief: 'Second exact brief\u001b[31m\n  Preserve indentation.' },
  ],
};

function assertCard(frame, width) {
  const [top, ...lines] = frame.split("\n");
  const rule = "─".repeat(width - 2);
  assert.equal(top, `╭${rule}╮`);
  assert.equal(lines.pop(), `╰${rule}╯`);
  assert.ok(lines.every((row) => row.startsWith("│") && row.endsWith("│") && visibleWidth(row) === width));
}

test("writable dispatch shows a focused compact card for the entire batch", async (t) => {
  const ui = terminal(t);
  const pending = confirmDispatch(ui.ctx, dispatch, undefined, ui.onClose);
  ui.input("y");
  assert.equal(ui.closed, false, "cannot approve before the first frame");
  const { anchor, width } = ui.options.overlayOptions;
  assert.equal(anchor, "center");
  assert.ok(width < ui.tui.terminal.columns);
  assert.equal(ui.options.blocked.kind, "permission");
  const frame = ui.render();
  assertCard(frame, width);
  assert.match(frame, /Launch 2 writable workers/);
  assert.match(frame, /unsandboxed access/);
  for (const text of ["release / Verify rollout (task-1)", dispatch.cwd, "1. Implement", "2. Test", "Enter/Esc Cancel (default)", "Inspect exact briefs", "y Approve launch"]) {
    assert.ok(frame.includes(text), text);
  }
  assert.doesNotMatch(frame, /Start of exact brief/);
  assert.equal(ui.press("y"), true);
  assert.equal(await pending, true);
});

test("writable dispatch inspects frozen details without approving and Enter defaults to cancel", async (t) => {
  const ui = terminal(t, { rows: 12 });
  const pending = confirmDispatch(ui.ctx, dispatch, undefined, ui.onClose);
  ui.render();
  ui.press("i", "y");
  assert.equal(ui.closed, false);
  assert.match(ui.render(), /Start of exact brief/);
  ui.press(END);
  const frame = ui.render();
  assert.match(frame, /FINAL EVIDENCE/);
  assert.ok(frame.includes('"Second exact brief\\u001b[31m"'), frame);
  assert.match(frame, /"  Preserve indentation."/);
  ui.input(ESC);
  ui.input("y");
  assert.equal(ui.closed, false, "returning from inspection needs a new compact frame before approval");
  assert.match(ui.render(), /Launch 2 writable workers/);
  assert.equal(ui.press(ENTER), false);
  assert.equal(await pending, false);
});

test("writable dispatch withholds approval when resize leaves no room for the complete card", async (t) => {
  const ui = terminal(t);
  const pending = confirmDispatch(ui.ctx, dispatch, undefined, ui.onClose);
  const needed = ui.render().split("\n").length;
  ui.tui.terminal.rows = needed;
  ui.input("y");
  assert.equal(ui.closed, false, "old frame is stale before resize renders");
  assert.match(ui.render(), /y Approve launch/);
  ui.tui.terminal.rows--;
  const tooShort = ui.render();
  assert.match(tooShort, /Enlarge pane to approve/);
  assert.doesNotMatch(tooShort, /Approve launch/);
  ui.press("y", "Y");
  assert.equal(ui.closed, false, "frame and action rows must fit together");

  ui.tui.terminal.rows = 20;
  ui.render();
  ui.tui.terminal.columns = 23;
  ui.input("y");
  assert.equal(ui.closed, false, "a width-only resize also invalidates approval");
  ui.tui.terminal.rows = 8;
  assertCard(ui.render(), 23);
  ui.press("y", "i");
  const inspection = ui.render();
  assertCard(inspection, 23);
  assert.match(inspection, /Exact briefs/);
  assert.match(inspection, /Start of exact brief/);
  assert.match(inspection, /PgUp\/PgDn/);
  ui.press(PGDN, "y");
  assert.equal(ui.closed, false);
  assert.doesNotMatch(ui.render(), /Start of exact brief|Approve launch/);
  ui.tui.terminal.columns = 40;
  ui.press(END);
  assert.match(ui.render(), /Preserve indentation/);
  ui.press(ENTER);
  ui.tui.terminal.rows = 2;
  assert.match(ui.render(), /Resize pane/);
  ui.press("y");
  assert.equal(ui.press(ESC), false);
  assert.equal(await pending, false);
});

test("a single writable dispatch falls back to Shift+y when y is mapped", async (t) => {
  const ui = terminal(t, { bindings: { "tui.select.pageDown": "y" } });
  const preview = { ...dispatch, cwd: "/checkouts/漢字\u001b[7m", briefs: [{ title: "**literal**\u202e", brief: "Exact" }] };
  const pending = confirmDispatch(ui.ctx, preview, undefined, ui.onClose);
  const frame = ui.render();
  for (const text of ["Launch 1 writable worker?", '"/checkouts/漢字\\u001b[7m"', "1. **literal**\\u{202e}", "Shift+y Approve launch"]) {
    assert.ok(frame.includes(text), text);
  }
  assert.doesNotMatch(frame, /2\. Test/);
  ui.press("y", "i", "Y");
  assert.equal(ui.closed, false);
  ui.press(ESC);
  assert.equal(ui.press("Y"), true);
  assert.equal(await pending, true);
});

test("background review grant requires every exact page in the current layout", async t => {
  const ui = terminal(t, { rows: 16 });
  const authorization = { mode: "reviewed", tools: ["write"], instructions: Array.from({ length: 45 }, (_, i) => `Rule ${i}`).join("\n") };
  const pending = confirmDispatch(ui.ctx, { ...dispatch, authorization }, undefined, ui.onClose);
  assert.match(ui.render(), /Coordinator-reviewed/);
  ui.press("y", "i", END, ESC, "y");
  assert.equal(ui.closed, false, "jumping to End does not cover skipped rules");
  ui.press("i");
  for (let page = 0; page < 12; page++) ui.press(PGDN);
  ui.press(ESC);
  assert.match(ui.render(), /y Approve launch/);
  ui.tui.terminal.rows++;
  ui.press("y");
  assert.equal(ui.closed, false, "resizing invalidates the exact review");
  ui.press("i");
  for (let page = 0; page < 12; page++) ui.press(PGDN);
  ui.press(ESC);
  assert.equal(ui.press("y"), true);
  assert.equal(await pending, true);
});

test("writable dispatch reports unavailable keys rather than hiding an approval", async (t) => {
  const ui = terminal(t, { bindings: { "tui.select.pageDown": ["y", "shift+y"] } });
  const pending = confirmDispatch(ui.ctx, dispatch, undefined, ui.onClose);
  assert.match(ui.render(), /Approval keys unavailable/);
  ui.press("y", "Y");
  assert.equal(ui.press(ENTER), false);
  assert.equal(await pending, false);
});

test("writable dispatch closes once when the project UI closes while inspecting", async (t) => {
  const ui = terminal(t);
  const stop = new AbortController();
  const pending = confirmDispatch(ui.ctx, dispatch, stop.signal, ui.onClose);
  ui.press("i");
  ui.close();
  stop.abort();
  ui.input("y");
  assert.equal(await pending, false);
});

test("writable dispatch is cancelled by an aborted tool while inspecting", async (t) => {
  const ui = terminal(t);
  const stop = new AbortController();
  const pending = confirmDispatch(ui.ctx, dispatch, stop.signal, ui.onClose);
  ui.press("i");
  stop.abort();
  assert.equal(await pending, false);
});

test("a confirmation supports paging but cannot approve until the end was displayed", (t) => {
  const ui = terminal(t, { rows: 5, cols: 28 });
  void confirmHandoff(ui.ctx, { label: "Release", note: handoff.note }, undefined, ui.onClose);
  assert.match(ui.render(), /Release/);
  ui.press("y", PGDN);
  assert.equal(ui.closed, false);
  assert.doesNotMatch(ui.render(), /Top line/);
  ui.input(END);
  ui.input("y");
  assert.equal(ui.closed, false, "no confirmation before the final preview frame");
  assert.match(ui.render(), /Last line/);
  assert.equal(ui.press("y"), true);
});
