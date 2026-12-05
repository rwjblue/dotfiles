import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const probe = fileURLToPath(new URL("./probe.mjs", import.meta.url));

test("SIGKILL while parked and after accepting the reply; one result after recovery", { timeout: 30_000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-projects-durable-"));
  const file = join(dir, "demo.sqlite");
  const children = [];
  function writer(...args) {
    const child = spawn(process.execPath, [probe, file, ...args], { stdio: ["ignore", "ignore", "inherit"] });
    children.push(child);
    return child;
  }
  const kill = async (child) => {
    const exit = once(child, "exit");
    child.kill("SIGKILL");
    assert.deepEqual(await exit, [null, "SIGKILL"]);
  };
  const run = (...args) => {
    const done = spawnSync(process.execPath, [probe, file, ...args], { encoding: "utf8", timeout: 7000 });
    assert.equal(done.status, 0, done.stderr || String(done.error));
    return JSON.parse(done.stdout);
  };
  async function waitFor(child, phase) {
    for (let i = 0; i < 40; i++) {
      assert.equal(child.exitCode, null, "the host exited before reaching the test checkpoint");
      const state = run("status");
      if (state.state === phase) return state;
      await delay(100);
    }
    assert.fail(`did not reach ${phase}`);
  }
  try {
    const first = writer("start");
    await delay(200);
    const waiting = await waitFor(first, "needs-you");
    assert.equal(waiting.taskState, "sleeping");
    assert.match(waiting.question, /text or JSON/i);
    await kill(first);

    assert.deepEqual(run("status"), waiting, "a readonly attachment sees the same parked task");
    const second = writer("answer", "JSON", "--hold-finish");
    const committing = await waitFor(second, "working");
    assert.equal(committing.child, waiting.child);
    assert.equal(committing.reply, "JSON");
    await kill(second);

    const recovered = run("resume");
    assert.equal(recovered.state, "ready");
    assert.equal(recovered.root, waiting.root);
    assert.equal(recovered.child, waiting.child);
    assert.equal(recovered.task, waiting.task);
    assert.equal(recovered.results.length, 1);
    assert.equal(recovered.results[0].reply, "JSON");
    assert.deepEqual(run("answer", "text"), recovered, "a late answer cannot alter the settled task");
  } finally {
    for (const child of children) if (child.exitCode === null && child.signalCode === null) {
      await kill(child);
    }
    rmSync(dir, { recursive: true, force: true });
  }
});
