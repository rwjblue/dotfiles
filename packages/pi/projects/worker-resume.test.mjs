import assert from "node:assert/strict";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { openRegistry } from "./registry.mjs";

function fixture(t, mode = "read-only", state = "needs-you") {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "pi-worker-resume-")));
  let now = 1000;
  const db = openRegistry({ file: join(dir, "board.sqlite"), now: () => now });
  t.after(() => { db.close(); rmSync(dir, { recursive: true, force: true }); });
  const parent = "coordinator", owner = "parent-attachment";
  const params = (id, owner, launch) => ({ id, owner, launch, cwd: dir, title: id,
    path: join(dir, `${id}.jsonl`), pid: process.pid });
  db.claim(params(parent, owner));
  db.attach("release", parent, true);
  const task = db.work.saveTask(parent, owner, { title: "Verify change", outcome: "Original deliverable" });
  const { id } = db.reserve({ parent, key: "assignment", title: "Worker", mode, task: task.id, brief: "Initial brief" });
  const launch = "dispatch-initial";
  const worker = "worker-attachment";
  assert.ok(db.beginOpen(id, launch));
  assert.ok(db.claim(params(id, worker, launch)));
  const path = params(id).path;
  writeFileSync(path, JSON.stringify({ type: "session", id, cwd: dir }) + "\n");
  db.acceptBrief(id, worker, "Initial brief");
  db.activity(id, worker, "ready");
  db.report(id, worker, state, "Original handback");
  const report = db.get(id).reportId;
  const preview = (question) => db.previewResume(parent, owner, id, question);
  const begin = (snapshot = preview(), ticket = "resume-approved", message = "Exact answer\n  including indentation.") =>
    db.beginResume(parent, owner, snapshot, ticket, message);
  return { db, dir, id, parent, owner, worker, task, launch, report, path, params, preview, begin, tick: (ms) => { now += ms; } };
}

test("autoquit is fenced against manual use and against an invalidated or foreign report", (t) => {
  const { db, worker, id, launch, report } = fixture(t);
  assert.equal(db.prepareAutoQuit(id, "wrong-owner", launch, report), false);
  assert.equal(db.prepareAutoQuit(id, worker, launch, "old-report"), false);
  assert.equal(db.prepareAutoQuit(id, worker, "ordinary-ticket", report), false);
  assert.equal(db.manualChat(id).attached, true);
  assert.equal(db.prepareAutoQuit(id, worker, launch, report), false, "manual open won the race");
});

test("quit wins only for the attached worker; board cannot expose it mid-shutdown", (t) => {
  const { db, worker, id, launch, report, params } = fixture(t);
  assert.ok(db.prepareAutoQuit(id, worker, launch, report));
  assert.throws(() => db.manualChat(id), /saving and quitting/);
  assert.equal(db.beginOpen(id, "manual-open"), false);
  db.release(id, worker);
  assert.equal(db.manualChat(id).attached, false);
  assert.ok(db.beginOpen(id, "manual-open"));
  assert.ok(db.claim(params(id, "human", "manual-open")));
  assert.equal(db.prepareAutoQuit(id, "human", launch, report), false);
  assert.equal(db.get(id).reportId, report);
});

test("approved answer is scoped to the one matching launch and attachment, and not replayed manually", (t) => {
  const { db, id, worker, params, preview, begin, report, task, path } = fixture(t);
  assert.throws(preview, /already open/);
  db.release(id, worker);
  assert.throws(() => preview("stale-question"), /question changed/);
  assert.ok(begin(preview(report)));
  assert.equal(db.pendingResume(id, "next", "resume-approved"), undefined);
  assert.equal(db.claim(params(id, "human")), false, "manual reopen cannot overtake a launch lease");
  assert.equal(db.claim(params(id, "next", "resume-other")), false);
  assert.equal(db.claim({ ...params(id, "next", "resume-approved"), cwd: "/other" }), false);
  assert.equal(db.claim({ ...params(id, "next", "resume-approved"), path: path + ".other" }), false);
  assert.ok(db.claim(params(id, "next", "resume-approved")));
  assert.match(db.pendingResume(id, "next", "resume-approved").prompt, /Exact answer\n  including indentation\./);
  assert.equal(db.work.pendingAnswer(id, "next", true), undefined, "legacy retry can't deliver a leased answer");
  assert.equal(db.claim(params(id, "duplicate", "resume-approved")), false);
  db.acceptResume(id, "wrong", "resume-approved");
  assert.ok(db.pendingResume(id, "next", "resume-approved"));
  db.acceptResume(id, "next", "resume-approved");
  assert.equal(db.pendingResume(id, "next", "resume-approved"), undefined);
  db.release(id, "next");
  assert.throws(preview, /already saved/);
  assert.ok(db.claim(params(id, "human")));
  assert.equal(db.pendingResume(id, "human", "resume-approved", true), undefined);
  assert.equal(db.get(id).task, task.id);
  assert.equal(db.get(id).mode, "read-only");
});

test("continuation requires the original open task, access, transcript and live approver", (t) => {
  const { db, id, worker, parent, owner, task, params, path, preview, begin } = fixture(t, "normal", "done");
  db.release(id, worker);
  const first = preview();
  assert.throws(() => begin({ ...first, scope: first.scope.replace('"normal"', '"read-only"') }), /changed/);
  assert.throws(() => db.previewResume(parent, "worker-written", id), /attached project coordinator/);
  assert.throws(() => db.previewResume(parent, owner, parent), /Choose a worker/);
  db.work.saveTask(parent, owner, { id: task.id, status: "done", verification: "Verified" });
  assert.throws(() => begin(first), /Reopen the task/);
  db.work.saveTask(parent, owner, { id: task.id, status: "planned" });
  assert.throws(() => begin(first), /changed/);
  rmSync(path);
  assert.throws(preview, /no saved transcript/);
  writeFileSync(path, '{"type":"session","id":"another"}\n');
  assert.throws(preview, /does not match/);
  writeFileSync(path, JSON.stringify({ type: "session", id }) + "\n");
  assert.ok(begin());
  db.release(parent, owner);
  assert.ok(db.claim(params(parent, "replacement")));
  assert.equal(db.claim(params(id, "next", "resume-approved")), false);
});

test("a linked manual or pre-upgrade worker has no automation grant from a report alone", (t) => {
  const { db, parent, owner, task, params } = fixture(t);
  const old = db.reserve({ parent, key: "old", title: "Older parked worker", mode: "normal", task: task.id, brief: "Legacy brief" });
  assert.ok(db.beginOpen(old.id, "legacy-ticket"));
  const args = params(old.id, "old", "legacy-ticket");
  assert.ok(db.claim(args));
  writeFileSync(args.path, JSON.stringify({ type: "session", id: old.id }) + "\n");
  db.acceptBrief(old.id, "old", "Legacy brief");
  db.report(old.id, "old", "needs-you", "Which environment?");
  const receipt = db.get(old.id).reportId;
  assert.equal(db.prepareAutoQuit(old.id, "old", "legacy-ticket", receipt), false);
  db.release(old.id, "old");
  assert.throws(() => db.previewResume(parent, owner, old.id, receipt), /delegated worker/);
  assert.ok(db.beginOpen(old.id, "manual-open"));
  assert.ok(db.claim(params(old.id, "human", "manual-open")));
});

test("a changed task revision invalidates even an already-approved lease", (t) => {
  const { db, id, worker, parent, owner, task, params, begin } = fixture(t);
  db.release(id, worker);
  assert.ok(begin());
  db.work.saveTask(parent, owner, { id: task.id, outcome: "Changed outcome" });
  assert.equal(db.claim(params(id, "next", "resume-approved")), false);
  assert.equal(db.pendingResume(id, "next", "resume-approved"), undefined);
});

test("cancelled pending tickets cannot claim; expired uncertain launches are never repeated", (t) => {
  const { db, id, worker, parent, owner, params, begin, tick } = fixture(t, "normal", "ready");
  db.release(id, worker);
  assert.ok(begin());
  db.cancelOpen(id, "resume-approved");
  assert.equal(db.claim(params(id, "late", "resume-approved")), false);
  assert.ok(begin(undefined, "resume-fresh-approval"));
  assert.throws(() => db.closeProject(parent, owner), /other chats/);
  tick(60_001);
  assert.equal(db.claim(params(id, "late", "resume-fresh-approval")), false);
  db.heartbeat(parent, owner);
  assert.throws(begin, /already saved/);
  assert.equal(db.closeProject(parent, owner), "release");
  assert.throws(begin, /active project/);
  db.reopenProject("release");
  assert.equal(db.claim(params(id, "late", "resume-fresh-approval")), false);
});
