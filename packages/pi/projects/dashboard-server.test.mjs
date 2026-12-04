import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createConnection, createServer } from "node:net";
import { test } from "node:test";
import { openRegistry } from "./registry.mjs";
import { libraryUrl, serveDashboard } from "./dashboard-server.mjs";
import { pendingReports } from "./inbox.mjs";

test("local dashboard follows registry changes and acknowledges only the displayed revision", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "pi-projects-web-"));
  const file = join(dir, "state.sqlite");
  const store = openRegistry({ file });
  const writer = openRegistry({ file });
  t.after(() => { writer.close(); store.close(); rmSync(dir, { recursive: true, force: true }); });
  for (const id of ["coordinator", "worker", "unfiled"]) {
    writer.claim({ id, owner: id, cwd: "/work", path: "/private/session.jsonl", title: id, pid: process.pid });
  }
  writer.attach("release", "coordinator", true);
  writer.attach("release", "worker");
  const task = writer.work.saveTask("coordinator", "coordinator", { title: "Validate release", outcome: "Run smoke checks." });
  const entry = writer.work.saveEntry("coordinator", "coordinator", {
    task: task.id, kind: "design", title: "Rollout design", body: "Default to opt-in.", source: "docs/release.md",
  });
  let boardReads = 0;
  const dashboard = await serveDashboard(store, { project: "release", onBoard: () => { boardReads++; } });
  try {
    const url = new URL(dashboard.url);
    assert.equal(url.hostname, "127.0.0.1");
    assert.equal(url.search, "");
    const http = (path, init) => fetch(new URL(path, url), init);
    const request = (path, init = {}) => http(path, {
      ...init, headers: { Authorization: `Bearer ${url.hash.slice(1)}`, ...init.headers },
    });
    const response = await http("/");
    assert.match(await response.text(), /Project dashboard/);
    assert.equal(response.headers.get("cache-control"), "no-store");
    assert.match(response.headers.get("content-security-policy"), /frame-ancestors 'none'/);
    assert.equal((await http("/api/board")).status, 401);
    assert.equal((await request("/api/board", { headers: { Origin: "https://example.org" } })).status, 403);
    for (const path of ["/app.mjs", "/board.css", "/board-view.mjs"]) assert.equal((await http(path)).status, 200);
    assert.equal(boardReads, 0, "assets and rejected requests are not a readiness signal");
    const first = await (await request("/api/board")).json();
    assert.equal(boardReads, 1);
    assert.equal(first.project, "release");
    assert.deepEqual(first.projects, [{ name: "release", coordinator: "coordinator", archivedAt: null }]);
    assert.ok(first.rows.every(({ project }) => project === "release"));
    assert.deepEqual(first.tasks.map((row) => row.id), [task.id]);
    assert.equal(first.library[0].id, entry.id);
    assert.equal(first.library[0].task, task.id);
    assert.equal((await request("/api/board", { method: "POST" })).status, 405);
    assert.ok(!first.rows.some((row) => "path" in row || "block" in row));
    assert.equal(first.rows.find(({ id }) => id === "worker").state, "idle");
    writer.handoffs.send({ sender: "worker", owner: "worker", project: "release", note: "Private addressed handoff" });
    const afterHandoff = await (await request("/api/board")).json();
    assert.equal(afterHandoff.rows.find(({ id }) => id === "coordinator").unreadHandoffs, 1);
    assert.doesNotMatch(JSON.stringify(afterHandoff), /Private addressed handoff/);
    writer.report("worker", "worker", "ready", "First draft");
    const fresh = await (await request("/api/board")).json();
    const row = fresh.rows.find(({ id }) => id === "worker");
    assert.equal(row.state, "ready");
    assert.equal(row.note, "First draft");
    const seen = ({ id, updated, reportId }, origin = url.origin) => request("/api/seen", {
      method: "POST", headers: { Origin: origin, "Content-Type": "application/json" },
      body: JSON.stringify({ id, updated, reportId }),
    });
    assert.equal((await seen(row, "https://example.org")).status, 403);
    writer.report("worker", "worker", "ready", "New draft");
    assert.equal((await seen(row)).status, 409);
    assert.equal((await seen(store.get("worker"))).status, 204);
    assert.equal(store.get("worker").state, "idle");
    assert.equal(pendingReports(store.list("release"), "coordinator", [])[0].note, "New draft");

    // A Rex forward is transparent TCP. The client browser sends its own port
    // in Host and Origin instead of the dashboard host's original port.
    const forward = createServer((client) => {
      const target = createConnection({ host: url.hostname, port: Number(url.port) });
      client.on("error", () => target.destroy());
      target.on("error", () => client.destroy());
      client.pipe(target).pipe(client);
    });
    await new Promise((resolve) => forward.listen(0, url.hostname, resolve));
    try {
      const forwarded = new URL(libraryUrl(url, "release", true));
      assert.equal(forwarded.hostname, "localhost");
      assert.equal(forwarded.hash, url.hash);
      assert.equal(forwarded.searchParams.get("view"), "library");
      assert.equal(forwarded.searchParams.get("project"), "release");
      forwarded.hostname = url.hostname;
      forwarded.port = String(forward.address().port);
      assert.match(await (await fetch(forwarded)).text(), /Project dashboard/);
      const token = { Authorization: `Bearer ${forwarded.hash.slice(1)}`, Connection: "close" };
      const forwardedRequest = (path, init = {}) => fetch(new URL(path, forwarded), {
        ...init, headers: { ...token, ...init.headers },
      });
      assert.equal((await forwardedRequest("/api/board")).status, 200);
      writer.report("worker", "worker", "ready", "Forwarded result");
      assert.equal((await forwardedRequest("/api/seen", { method: "POST", body: JSON.stringify(store.get("worker")),
        headers: { Origin: forwarded.origin, "Content-Type": "application/json" } })).status, 204);
    } finally { await new Promise((resolve) => forward.close(resolve)); }

    writer.release("worker", "worker");
    writer.closeProject("coordinator", "coordinator");
    const archive = await (await request("/api/board")).json();
    assert.equal(typeof archive.projects[0].archivedAt, "number");
    assert.equal(archive.library[0].id, entry.id);
  } finally { await dashboard.close(); }
});
