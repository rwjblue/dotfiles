import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, realpathSync, renameSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { workspace } from "./durable-protocol.mjs";
import { openRegistry } from "./registry.mjs";

function fixture(t) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "pd-registry-")));
  const file = join(dir, "state", "durable-board.sqlite");
  const cwd = join(dir, "checkout");
  mkdirSync(cwd);
  const db = openRegistry({ file });
  t.after(() => { db.close(); rmSync(dir, { recursive: true, force: true }); });
  db.claim({ id: "parent", owner: "owner", pid: process.pid, cwd, path: join(dir, "parent.jsonl"), title: "Coordinator" });
  db.attach("alpha", "parent", true);
  const task = db.work.saveTask("parent", "owner", { title: "Check", outcome: "Test exact scope" });
  const spec = { parent: "parent", key: "batch", mode: "normal", task: task.id, workspace: workspace(cwd),
    model: { provider: "fixture", modelId: "fake" }, thinkingLevel: "off" };
  const briefs = [{ title: "One", brief: "Original" }, { title: "Two", brief: "Exact" }];
  const reserve = () => db.reserveWorkers(spec, briefs, "owner");
  return { db, dir, cwd, task, spec, briefs, reserve };
}

test("an unchanged batch reuses saved exact intent; never attaches a native worker transcript", t => {
  const { db, cwd, spec, briefs, reserve } = fixture(t);
  assert.deepEqual(db.reserveWorkers(spec, briefs, "owner", true), []);
  assert.equal(db.list("alpha").length, 1);
  const [worker, peer] = reserve();
  assert.equal(worker.path, null);
  assert.notEqual(worker.id, peer.id);
  const id = db.durable.binding(worker.id).dispatch;
  assert.equal(db.durable.intent(id).command.data.text, "Original");
  assert.deepEqual(reserve().map(r => [r.id, r.created]), [[worker.id, false], [peer.id, false]]);
  assert.throws(() => db.reserveWorkers(spec, [{ ...briefs[0], brief: "Changed" }, briefs[1]], "owner"), /different/);
  assert.equal(db.beginOpen(worker.id, "ticket"), true);
  assert.equal(db.claim({ id: worker.id, path: join(cwd, "native.jsonl"), cwd, owner: "native", pid: process.pid, launch: "ticket" }), false);
  assert.equal(db.attachWorker(worker.id, "client", process.pid, "block", "other-ticket"), false);
  assert.equal(db.attachWorker(worker.id, "client", process.pid, "block", "ticket"), true);
  assert.equal(db.beginOpen(worker.id, "other-ticket"), false);
  db.release(worker.id, "client");
  assert.equal(db.attachWorker(worker.id, "client", process.pid, "block", "ticket"), false);
});

test("task revision, approval owner, and checkout changes do not widen a saved command", t => {
  const { db, cwd, dir, task, reserve } = fixture(t);
  const [a, b] = reserve();
  const command = { id: randomUUID(), worker: a.id, kind: "follow-up", expected: { rev: 5, run: null }, data: { text: "Exact reply" } };
  assert.throws(() => db.durable.save(command, { parent: "parent", owner: "wrong", revision: task.updated }), /attached/);
  db.durable.save(command, { parent: "parent", owner: "owner", revision: task.updated });
  assert.deepEqual(db.durable.admit(command.id).command, command);
  assert.throws(() => db.durable.save({ ...command, kind: "send" }), /other intent/);
  db.work.saveTask("parent", "owner", { id: task.id, nextAction: "New revision" });
  assert.throws(() => db.durable.admit(command.id), /Task changed/);
  const stale = db.durable.binding(b.id).dispatch;
  renameSync(cwd, join(dir, "moved"));
  mkdirSync(cwd);
  assert.throws(() => db.durable.admit(stale), /checkout has changed/);
});

test("legacy SQLite data is rejected, not upgraded or rewritten", t => {
  const { dir } = fixture(t);
  const file = join(dir, "board.sqlite");
  const old = new DatabaseSync(file);
  old.exec("CREATE TABLE delegated_workers (id TEXT); INSERT INTO delegated_workers VALUES ('original');");
  old.close();
  const bytes = readFileSync(file);
  assert.throws(() => openRegistry({ file }), /fresh/);
  assert.deepEqual(readFileSync(file), bytes);
});

test("handbacks project once and survive a closed coordinator and a board acknowledgement", t => {
  const { db, reserve } = fixture(t);
  const [worker] = reserve();
  db.release("parent", "owner");
  const report = randomUUID();
  const view = { rev: 1, handbacks: [{ id: report, state: "ready", note: "Passed" }] };
  db.durable.project(worker.id, view, process.pid);
  const { updated, reportId, state } = db.get(worker.id);
  assert.equal(state, "ready");
  assert.equal(reportId, report);
  assert.equal(db.seen(worker.id, updated, reportId), true);
  db.durable.project(worker.id, view, process.pid);
  assert.equal(db.get(worker.id).state, "idle");
  assert.deepEqual(db.durable.reports("parent"), [{ report, chat: worker.id, title: "One", state: "ready", note: "Passed" }]);
  assert.equal(db.get("parent").attached, false);
});
