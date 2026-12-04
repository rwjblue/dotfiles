import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { Worker } from "node:worker_threads";
import { once } from "node:events";
import { defaultFile, openRegistry } from "./registry.mjs";
import { pendingReports } from "./inbox.mjs";

test("the registry honors portable per-user state locations", () => {
  assert.equal(defaultFile({}, "darwin", "/home/person"), "/home/person/.local/state/pi-projects/board.sqlite");
  assert.equal(defaultFile({ XDG_STATE_HOME: "/state" }, "linux", "/home/person"), "/state/pi-projects/board.sqlite");
  assert.equal(defaultFile({ XDG_STATE_HOME: "relative" }, "linux", "/home/person"), "/home/person/.local/state/pi-projects/board.sqlite");
  const local = String.raw`C:\Users\Person\AppData\Local`;
  assert.equal(defaultFile({ LOCALAPPDATA: local }, "win32", String.raw`C:\Users\Person`), `${local}\\pi-projects\\board.sqlite`);
  assert.equal(defaultFile({ PI_PROJECTS_DIR: "/test board" }, "linux", "/home/person"), "/test board/board.sqlite");
  assert.throws(() => defaultFile({ PI_PROJECTS_DIR: "relative" }, "linux", "/home/person"), /absolute/);
});

test("Pi and the dashboard can open a new registry at the same time", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-projects-start-"));
  const gate = new Int32Array(new SharedArrayBuffer(4));
  const source = `
    import { parentPort, workerData } from "node:worker_threads";
    import { openRegistry } from "${new URL("./registry.mjs", import.meta.url).href}";
    const gate = new Int32Array(workerData.gate);
    parentPort.postMessage("ready");
    Atomics.wait(gate, 0, 0);
    const store = openRegistry({ file: workerData.file });
    parentPort.postMessage(store.list());
    store.close();
  `;
  const workers = Array.from({ length: 6 }, () => new Worker(new URL(`data:text/javascript,${encodeURIComponent(source)}`),
    { workerData: { gate: gate.buffer, file: join(dir, "state.sqlite") } }));
  try {
    await Promise.all(workers.map((worker) => once(worker, "message")));
    const reads = workers.map((worker) => once(worker, "message"));
    Atomics.store(gate, 0, 1);
    Atomics.notify(gate, 0);
    for (const [rows] of await Promise.all(reads)) assert.deepEqual(rows, []);
    await Promise.all(workers.map((worker) => worker.threadId === -1 ? null : once(worker, "exit")));
  } finally {
    await Promise.all(workers.map((worker) => worker.terminate()));
    rmSync(dir, { recursive: true, force: true });
  }
});

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), "pi-projects-"));
  const file = join(dir, "board.sqlite");
  let now = 100_000;
  const options = { file, now: () => now, alive: (pid) => pid === 123 };
  const store = openRegistry(options);
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });
  const session = (id, pid = 123, owner = id, launch = null) =>
    store.claim({ id, owner, pid, cwd: "/example", path: `/example/${id}.jsonl`, title: id, block: "block:test", launch });
  return { store, options, session, advance: (ms) => now += ms };
}

test("retries stay working; prompts and interruption never imply done", (t) => {
  const { store, session, advance } = fixture(t);
  session("a");
  store.activity("a", "a", "working");
  store.prompt("a", "a", "Allow change?");
  assert.equal(store.get("a").state, "needs-you");
  store.prompt("a", "a", null);
  assert.equal(store.get("a").state, "working");
  advance(35_000);
  assert.equal(store.get("a").state, "interrupted");
  store.heartbeat("a", "a");
  store.activity("a", "a", "ready");
  store.release("a", "a");
  assert.equal(store.get("a").state, "ready");
});

test("a question stays visible when the tab is closed; detach keeps the transcript", (t) => {
  const { store, session, options } = fixture(t);
  session("root");
  session("child");
  store.attach("alpha", "root", true);
  store.attach("alpha", "child");
  store.report("child", "child", "needs-you", "Which API?");
  store.prompt("child", "child", "Choose a theme");
  assert.equal(store.get("child").note, "Which API?", "a Pi prompt cannot mask the published question");
  store.release("child", "child");
  const reopened = openRegistry(options);
  try {
    assert.equal(reopened.get("child").state, "needs-you");
    assert.equal(reopened.get("child").parent, "root");
    assert.equal(reopened.get("child").note, "Which API?");
    assert.throws(() => reopened.detach("root"), /coordinator/i);
    reopened.detach("child");
    assert.equal(reopened.get("child").project, null);
    assert.equal(reopened.get("child").path, "/example/child.jsonl");
  } finally {
    reopened.close();
  }
});

test("registration does not move workers or replace the coordinator", (t) => {
  const { store, session } = fixture(t);
  session("root");
  session("other");
  store.attach("alpha", "root", true);
  assert.throws(() => store.attach("alpha", "other", true), /coordinator/i);
  store.attach("alpha", "other");
  assert.throws(() => store.attach("beta", "other", true), /detach/i);
  assert.equal(store.get("other").parent, "root");
});

test("one child is reserved, and its brief survives a failed prompt until accepted", (t) => {
  const { store, options, session, advance } = fixture(t);
  session("root");
  store.attach("alpha", "root", true);
  const task = { parent: "root", key: "call-42", title: "Check API", brief: "Inspect", mode: "read-only" };
  const worker = store.reserve(task);
  const peer = openRegistry(options);
  try {
    assert.equal(peer.reserve(task).id, worker.id);
    assert.throws(() => peer.reserve({ ...task, brief: "Different" }), /different/i);
    assert.equal(store.beginOpen(worker.id, "launch-a"), true);
    assert.equal(peer.beginOpen(worker.id, "launch-b"), false);
    peer.cancelOpen(worker.id, "launch-b");
    assert.equal(session(worker.id, 456, "unreserved"), false, "a direct open cannot consume someone else's launch");
    assert.equal(session(worker.id, 123, worker.id, "launch-a"), true);
    assert.equal(store.brief(worker.id, worker.id), "Inspect");
    assert.equal(store.get(worker.id).state, "interrupted");
    assert.match(store.get(worker.id).note, /\/project start/);
    assert.equal(peer.acceptBrief(worker.id, "other-owner", "Inspect"), false);
    advance(65_000);
    assert.equal(peer.beginOpen(worker.id, "launch-b"), false, "stale live process must not be replaced");
    assert.equal(session(worker.id, 456, "other-owner"), false);
    store.release(worker.id, worker.id);
    assert.equal(session(worker.id, 123, "replay", "launch-a"), false);
    assert.equal(store.brief(worker.id, worker.id), null);
    assert.equal(peer.beginOpen(worker.id, "launch-b"), true);
    assert.equal(session(worker.id, 123, "new-owner", "launch-b"), true);
    assert.equal(peer.brief(worker.id, "new-owner"), "Inspect");
    assert.equal(peer.acceptBrief(worker.id, "new-owner", "Inspect"), true);
    assert.equal(peer.brief(worker.id, "new-owner"), null);
  } finally {
    peer.close();
  }
});

test("an acknowledgement cannot hide a newer report written in the same millisecond", (t) => {
  const { store, session } = fixture(t);
  session("a");
  store.report("a", "a", "ready", "First");
  const first = store.get("a");
  store.report("a", "a", "ready", "Second");
  const second = store.get("a");
  assert.ok(second.updated > first.updated);
  assert.equal(store.seen("a", first.updated, first.reportId), false);
  assert.equal(store.get("a").note, "Second");
  assert.equal(store.seen("a", second.updated, second.reportId), true);
});

test("a ready receipt cannot hide a second ordinary turn or a newer prompt at a frozen clock", (t) => {
  const { store, options, session } = fixture(t);
  session("a");
  const peer = openRegistry(options);
  try {
    store.activity("a", "a", "ready");
    const first = peer.get("a");
    store.activity("a", "a", "working");
    store.activity("a", "a", "ready");
    store.rename("a", "a", "After the second turn");
    assert.equal(peer.seen("a", first.updated, first.reportId), false);

    const second = peer.get("a");
    store.prompt("a", "a", "Pick a channel");
    assert.equal(peer.get("a").state, "needs-you");
    // Even a receipt with the current revision cannot acknowledge a live prompt.
    assert.equal(peer.seen("a", peer.get("a").updated, second.reportId), false);
    store.prompt("a", "a", null);
    const current = peer.get("a");
    assert.equal(peer.seen("a", second.updated, second.reportId), false);
    assert.equal(peer.seen("a", current.updated, current.reportId), true);
  } finally { peer.close(); }
});

test("a new ordinary result keeps a previous explicit report as history, not the current note", (t) => {
  const { store, session } = fixture(t);
  session("a");
  store.report("a", "a", "ready", "Earlier report");
  const { updated, reportId } = store.get("a");
  assert.equal(store.seen("a", updated, reportId), true);
  store.activity("a", "a", "working");
  store.activity("a", "a", "ready");
  const current = store.get("a");
  assert.equal(current.state, "ready");
  assert.equal(current.note, null);
  assert.equal(current.reportNote, "Earlier report");
});

test("marking a result seen on the board does not withhold the report from the coordinator", (t) => {
  const { store, session } = fixture(t);
  session("root");
  session("worker");
  store.attach("alpha", "root", true);
  store.attach("alpha", "worker");
  store.report("worker", "worker", "ready", "Rollout verified");
  const { id, updated, reportId } = store.get("worker");
  assert.equal(store.seen(id, updated, reportId), true);
  assert.equal(store.get(id).state, "idle");
  assert.deepEqual(pendingReports(store.list("alpha"), "root", []), [
    { chat: id, title: "worker", state: "ready", note: "Rollout verified", report: reportId },
  ]);
  assert.deepEqual(pendingReports(store.list("alpha"), "root", [reportId]), []);
  store.report(id, "worker", null);
  assert.deepEqual(pendingReports(store.list("alpha"), "root", []), []);
});

test("a dead owner cannot overwrite the newer attachment", (t) => {
  const { store, session } = fixture(t);
  session("x", 456, "dead");
  store.activity("x", "dead", "working");
  assert.equal(session("x", 123, "new"), true);
  assert.equal(store.get("x").state, "interrupted");
  store.report("x", "dead", "done", "stale");
  assert.equal(store.get("x").state, "interrupted");
  store.report("x", "new", "done", "verified");
  assert.equal(store.get("x").state, "done");
});
