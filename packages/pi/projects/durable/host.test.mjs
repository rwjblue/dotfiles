import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { openRegistry } from "../registry.mjs";
import { expect, workerRequest, workspace } from "../durable-protocol.mjs";

const script = fileURLToPath(new URL("./host-fixture.mjs", import.meta.url));
async function until(check) {
  for (let i = 0; i < 300; i++) {
    const value = await check();
    if (value) return value;
    await delay(10);
  }
  assert.fail("Worker did not reach the expected state");
}

test("one writer; SIGKILL while parked, after answer admission and after effect; read-only reconnect", { timeout: 25000 }, async t => {
  const cwd = realpathSync(mkdtempSync("/tmp/pd-host-"));
  const file = join(cwd, "state", "durable-board.sqlite"), audit = join(cwd, "audit");
  const store = openRegistry({ file });
  const children = [];
  t.after(async () => {
    for (const c of children) {
      if (c.exitCode !== null || c.signalCode !== null) continue;
      c.kill("SIGKILL");
      await once(c, "exit");
    }
    store.close();
    rmSync(cwd, { recursive: true, force: true });
  });
  const tmpdir = join(cwd, "tmp");
  mkdirSync(tmpdir);
  const parent = randomUUID();
  store.claim({ id: parent, owner: "owner", cwd, path: join(cwd, "manual.jsonl"), pid: process.pid, title: "Coordinator" });
  store.attach("local", parent, true);
  const task = store.work.saveTask(parent, "owner", { title: "Test recovery", outcome: "One effect at most" });
  const [{ id: worker }] = store.reserveWorkers({ parent, key: "dispatch", task: task.id, mode: "normal", model: { provider: "faux", modelId: "faux-1" },
    thinkingLevel: "off", workspace: workspace(cwd) }, [{ title: "Worker", brief: "Ask before acting." }], "owner");
  const dispatch = store.durable.binding(worker).dispatch;
  const request = (op, fields = {}) => workerRequest(file, { op, worker, ...fields });
  const apply = id => request("apply", { id });
  const inspect = () => request("inspect");
  function save(kind, view, data = {}) {
    const id = randomUUID();
    store.durable.save({ id, worker, kind, expected: expect(view), data });
    return id;
  }
  async function start(phase, duplicate = false) {
    const c = spawn(process.execPath, [script, file, phase, audit], { cwd,
      env: { HOME: cwd, TMPDIR: tmpdir, PATH: "/usr/bin:/bin" }, stdio: ["ignore", "pipe", "pipe", "ipc"] });
    children.push(c);
    c.points = [];
    let error = "";
    c.stderr.on("data", data => { error += data; });
    c.on("message", point => c.points.push(point));
    if (duplicate) { assert.equal((await once(c, "exit"))[0], 1); assert.match(error, /locked/); }
    else await until(() => { assert.equal(c.exitCode, null, error); return c.points.includes("ready"); });
    return c;
  }
  const kill = async c => { c.kill("SIGKILL"); await once(c, "exit"); };
  let c = await start("park");
  await start("park", true);
  await assert.rejects(inspect(), /No admitted dispatch/);
  assert.equal(existsSync(join(cwd, "state", `${worker}.sqlite`)), false);
  assert.equal((await apply(dispatch)).state, "applied");
  const parked = await until(async () => { const v = await inspect(); return v.question && v; });
  await kill(c);
  c = await start("accept");
  const restored = await inspect();
  assert.equal(restored.paused, true);
  assert.equal(restored.run, parked.run);
  assert.deepEqual(restored.question, parked.question);
  assert.equal((await apply(dispatch)).state, "applied"); // retry only returns a receipt
  assert.equal((await inspect()).paused, true);
  const answer = save("answer", restored, { answer: "Green" });
  const waiting = assert.rejects(apply(answer), /disconnected/);
  await until(() => c.points.includes("accepted"));
  await kill(c);
  await waiting;

  c = await start("effect");
  assert.equal((await inspect()).run, parked.run);
  assert.equal((await request("receipt", { id: answer })).state, "applied");
  assert.equal((await apply(answer)).state, "applied");
  assert.equal((await inspect()).paused, true);
  assert.equal(existsSync(audit), false);
  await apply(save("recover", await inspect(), { action: "resume" }));
  const gate = await until(async () => { const v = await inspect(); return v.question?.name === "bash" && v; });
  assert.equal(gate.run, parked.run);
  assert.equal(readFileSync(audit, "utf8").split("Green").length - 1, 1);
  assert.deepEqual(gate.question.args, { command: "printf 'once\\n' >> effect.txt" });
  await apply(save("decide", gate, { allow: true }));
  await until(() => c.points.includes("effect"));
  await kill(c);

  c = await start("check");
  const interrupted = await inspect();
  assert.equal(interrupted.effect.question, gate.question.id);
  assert.equal(interrupted.run, parked.run);
  await assert.rejects(apply(save("recover", interrupted, { action: "resume", effect: interrupted.effect.question })), /cannot be resumed/);
  const discard = save("recover", interrupted, { action: "discard", effect: interrupted.effect.question });
  assert.equal((await apply(discard)).state, "applied");
  assert.equal((await inspect()).run, null);
  assert.equal((await inspect()).effect, null);
  assert.equal(readFileSync(join(cwd, "effect.txt"), "utf8"), "once\n");
  assert.doesNotMatch(readFileSync(audit, "utf8"), /UNEXPECTED/);
});
