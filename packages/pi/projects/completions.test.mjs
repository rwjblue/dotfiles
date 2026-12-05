import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { openRegistry } from "./registry.mjs";

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), "pi completion registry "));
  const pids = new Set([1, 2]);
  const options = { file: join(dir, "board.sqlite"), alive: (pid) => pids.has(pid) };
  const db = openRegistry(options);
  const peer = openRegistry(options);
  t.after(() => { peer.close(); db.close(); rmSync(dir, { recursive: true, force: true }); });
  const attach = (id, owner = id, pid = 1, store = db) => store.claim({ id, owner, pid, cwd: dir, path: join(dir, id + ".jsonl"), title: id });
  assert.ok(attach("parent"));
  db.attach("alpha", "parent", true);
  const task = db.work.saveTask("parent", "parent", { title: "Release", outcome: "Verify the rollout" });
  const worker = db.reserve({ parent: "parent", key: "one", title: "Check", mode: "normal", task: task.id }).id;
  assert.ok(attach(worker, worker, 2));
  const report = (note = "Tests passed", kind = "ready", handback = true) => {
    db.activity(worker, worker, "working");
    return db.report(worker, worker, kind, note, { handback });
  };
  const settle = (candidate, store = db) => {
    db.activity(worker, worker, "ready");
    return candidate && store.completions.publish(worker, worker, candidate);
  };
  const enable = () => db.completions.set("parent", "parent", true);
  const claim = (store = db, owner = "parent") => store.completions.claim("parent", owner);
  return { db, peer, pids, attach, task, worker, report, settle, enable, claim };
}

test("opt-in is coordinator-only, non-retroactive, and scoped to a fresh linked handback", (t) => {
  const { db, attach, worker, report, settle, enable, claim } = fixture(t);
  assert.equal(db.completions.setting("parent", "parent"), false);
  assert.throws(() => db.completions.set(worker, worker, true), /coordinator/);
  assert.throws(() => db.completions.set("parent", worker, true), /coordinator/);
  const before = report("Before approval");
  enable();
  assert.equal(before, undefined);
  assert.equal(settle(before), undefined);
  assert.equal(claim(), undefined);
  assert.equal(db.get(worker).reportNote, "Before approval");
  assert.equal(report("Manual result", "done", false), undefined);
  assert.equal(report("Need input", "needs-you"), undefined);
  db.activity("parent", "parent", "working");
  assert.equal(db.report("parent", "parent", "ready", "Coordinator report", { handback: true }), undefined);
  assert.ok(attach("standalone"));
  db.activity("standalone", "standalone", "working");
  assert.equal(db.report("standalone", "standalone", "done", "Unlinked report", { handback: true }), undefined);
  const candidate = report("Linked evidence");
  db.detach(worker);
  db.attach("alpha", worker);
  assert.equal(settle(candidate), false, "detach and rejoin does not restore an old receipt");
});

test("one typed completion is claimed across connections and reload, even if republished", (t) => {
  const { db, peer, attach, worker, task, report, settle, enable, claim } = fixture(t);
  enable();
  const first = report();
  assert.equal(first.task, task.id);
  assert.equal(claim(), undefined, "the report alone is not a signal");
  assert.equal(settle(first), true);
  db.activity("parent", "parent", "working");
  assert.equal(claim(peer), undefined, "a busy parent leaves the completion unclaimed");
  assert.equal(attach("parent", "duplicate", 2, peer), false);
  db.release("parent", "parent", { keepCompletions: true });
  assert.ok(attach("parent", "reloaded", 1, peer));
  assert.equal(claim(db), undefined, "a stale attachment cannot claim");
  const completion = claim(peer, "reloaded");
  assert.deepEqual({ ...completion }, { receipt: first.receipt, title: worker, kind: "ready", note: "Tests passed", taskOutcome: "Verify the rollout" });
  assert.equal(db.completions.current("parent", "reloaded", completion), true);
  assert.equal(settle(first), false, "publishing twice cannot reset the claim");
  assert.equal(claim(peer, "reloaded"), undefined);
  assert.equal(report(), undefined, "an identical handback preserves normal receipts but does not make a new completion");
  assert.notEqual(db.get(worker).reportId, first.receipt);
  assert.ok(!db.completions.current("parent", "reloaded", completion));
  assert.equal(settle(report("New evidence", "done")), true);
  assert.equal(claim(peer, "reloaded").kind, "done");
});

test("off and archive invalidate both queued and claimed completions without clearing reports", (t) => {
  const { db, worker, report, settle, enable, claim } = fixture(t);
  enable();
  const first = report("Old approval");
  db.completions.set("parent", "parent", false);
  enable();
  assert.equal(settle(first), false, "off/on does not reuse approval for an unsettled handback");
  assert.equal(settle(report("Current approval")), true);
  const second = claim();
  db.completions.set("parent", "parent", false);
  enable();
  assert.ok(!db.completions.current("parent", "parent", second));
  assert.equal(settle(report("Queued before archive")), true);
  db.release(worker, worker);
  db.closeProject("parent", "parent");
  assert.equal(claim(), undefined);
  db.reopenProject("alpha");
  assert.equal(db.completions.setting("parent", "parent"), false);
  enable();
  assert.equal(claim(), undefined);
  assert.equal(db.get(worker).reportNote, "Queued before archive");
});

test("closed or crashed attachments do not replay completions on manual reopen", (t) => {
  const { db, peer, pids, attach, report, settle, enable, claim } = fixture(t);
  enable();
  assert.equal(settle(report("Before quit")), true);
  db.release("parent", "parent");
  assert.equal(settle(report("While closed")), false);
  assert.ok(attach("parent", "again"));
  assert.equal(claim(db, "again"), undefined);
  assert.equal(settle(report("Before crash")), true);
  pids.delete(1);
  assert.ok(attach("parent", "replaced", 2, peer));
  assert.equal(claim(peer, "replaced"), undefined);
  assert.equal(settle(report("Fresh after reload")), true);
  assert.equal(claim(peer, "replaced").note, "Fresh after reload");
});

test("changed reports and board acknowledgements invalidate their pending signal", (t) => {
  const { db, worker, report, settle, enable, claim } = fixture(t);
  enable();
  assert.equal(settle(report()), true);
  const row = db.get(worker);
  assert.equal(db.seen(worker, row.updated, row.reportId), true);
  assert.equal(claim(), undefined);
  assert.equal(report(), undefined, "acknowledgement doesn't make an old handback new again");
  const replaced = report("Candidate");
  assert.equal(report("Now blocked", "needs-you"), undefined);
  assert.equal(settle(replaced), false);
  assert.equal(claim(), undefined);
});
