import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { test } from "node:test";
import { openRegistry } from "./registry.mjs";

const helper = new URL("./library-pane.mjs", import.meta.url).href;
const launcher = `import { runLibraryPane } from ${JSON.stringify(helper)};
await runLibraryPane(...process.argv.slice(1));`;
const stub = `#!/usr/bin/env node
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
assert.equal(process.env.REX_BLOCK, undefined, 'overlay must not be available');
assert.equal(process.env.LEAF_BROWSER_LOG, undefined);
assert.equal(process.argv[2], 'browser');
const address = new URL(process.argv[3]);
assert.equal(address.hostname, '127.0.0.1');
assert.equal(address.searchParams.get('view'), 'library');
assert.equal(address.searchParams.get('project'), 'release');
assert.match(address.hash, /^#[a-zA-Z0-9_-]{32}$/);
const board = new URL('/api/board', address);
assert.equal((await fetch(board)).status, 401);
const auth = { Authorization: 'Bearer ' + address.hash.slice(1) };
assert.equal((await fetch(board, { headers: { ...auth, Origin: 'https://example.org' } })).status, 403);
const data = await (await fetch(board, { headers: auth })).json();
assert.equal(data.project, 'release');
assert.equal(data.rows[0].title, 'Scratch');
if (process.env.IGNORE_TERM === 'true') process.on('SIGTERM', () => {});
writeFileSync(join(process.env.SCRATCH, 'leaf.json'), JSON.stringify({ pid: process.pid, origin: address.origin }));
setInterval(() => {}, 1000);
`;

for (const signal of ["SIGHUP", "SIGTERM"]) {
  test(`pane ${signal} stops Leaf and its private dashboard`, { skip: process.platform === "win32", timeout: 15000 }, async (t) => {
    const scratch = mkdtempSync(join(tmpdir(), "pi-leaf-lifecycle-"));
    t.after(() => rmSync(scratch, { recursive: true, force: true }));
    const db = join(scratch, "board.sqlite");
    const leaf = join(scratch, "leaf.mjs");
    writeFileSync(leaf, stub, { mode: 0o700 });
    const store = openRegistry({ file: db });
    store.claim({ id: "test", owner: "test", title: "Scratch", cwd: scratch, path: join(scratch, "scratch.jsonl"), pid: process.pid });
    store.attach("release", "test", true);
    store.close();
    const pane = spawn(process.execPath, ["--input-type=module", "-e", launcher, leaf, db, "release"], {
      env: { ...process.env, PATH: `${dirname(process.execPath)}:${process.env.PATH}`, REX_BLOCK: "scratch",
        LEAF_BROWSER_LOG: join(scratch, "must-not-exist.log"), SCRATCH: scratch, IGNORE_TERM: signal === "SIGTERM" ? "true" : "false" },
      stdio: ["ignore", "pipe", "pipe"],
    });
    const exit = once(pane, "exit");
    let output = "";
    pane.stdout.setEncoding("utf8").on("data", chunk => { output += chunk; });
    let record;
    try {
      for (let i = 0; i < 100 && pane.exitCode === null && !record; i++) {
        try { record = JSON.parse(readFileSync(join(scratch, "leaf.json"), "utf8")); }
        catch { await delay(25); }
      }
      assert.ok(record, "fake Leaf reached the authenticated dashboard");
      assert.match(output, /:state=idle/);
      assert.doesNotMatch(output, /http|Bearer|#\w{32}/);
      assert.equal((await fetch(new URL("/api/board", record.origin))).status, 401);
      pane.kill(signal);
      assert.deepEqual(await exit, [0, null]);
      assert.throws(() => process.kill(record.pid, 0), { code: "ESRCH" });
      await assert.rejects(fetch(record.origin));
    } finally {
      if (pane.exitCode === null && pane.signalCode === null) pane.kill("SIGTERM");
      await exit;
    }
  });
}
