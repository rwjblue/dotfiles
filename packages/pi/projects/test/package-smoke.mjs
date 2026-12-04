import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { withRpc } from "./rpc-fixture.mjs";

assert.ok(process.argv[2], "Usage: node test/package-smoke.mjs <Pi CLI JS path> [package directory]");
const cli = resolve(process.argv[2]);
const source = process.argv[3] ? resolve(process.argv[3]) : fileURLToPath(new URL("..", import.meta.url));
const scratch = mkdtempSync(join(tmpdir(), "pi projects package "));
const env = { ...process.env, PI_CODING_AGENT_DIR: join(scratch, "agent"), PI_PROJECTS_DIR: join(scratch, "state") };
for (const key of ["REX_BLOCK", "REX_SERVER", "PI_PROJECTS_LAUNCH"]) delete env[key];
const rpc = ["--mode", "rpc", "--offline", "--no-mcp", "--no-approve", "--no-skills"];
const getCommands = JSON.stringify({ type: "get_commands" }) + "\n";
const prompt = (message, ...args) => withRpc(cli, args, { cwd: scratch, env }, async ({ send, events }) => {
  const response = await send({ type: "prompt", message });
  assert.equal(response.disposition, "handled");
  const errors = events.filter((event) => event.method === "notify" && event.notifyType === "error");
  assert.equal(errors.length, 0, errors.map((event) => event.message).join("\n"));
});

function run(script, args, input) {
  const result = spawnSync(process.execPath, [script, ...args], { cwd: scratch, env, encoding: "utf8", input, timeout: 30_000 });
  assert.equal(result.status, 0, result.error?.message ?? result.stderr);
  return result.stdout;
}

try {
  run(cli, ["install", source]);
  // Rex-launched workers name the extension explicitly even when the package is installed.
  for (const extra of [[], ["--extension", join(source, "projects.ts")]]) {
    const output = run(cli, ["--no-session", ...rpc, ...extra], getCommands);
    const names = output.split(/\r?\n/).filter((line) => line.startsWith("{")).map(JSON.parse)
      .find((response) => response.command === "get_commands")?.data.commands.map((entry) => entry.name);
    assert.deepEqual(names?.filter((name) => /^projects?(?::|$)/.test(name)).sort(), ["project", "projects"], output);
  }
  assert.deepEqual(JSON.parse(run(join(source, "board.mjs"), ["--json"])), []);
  const board = (...args) => run(join(source, "board.mjs"), args);
  await prompt("/project create fresh", "--name", "Not saved");
  const [fresh] = JSON.parse(board("--json", "--project=fresh"));
  assert.equal(fresh.title, "fresh");
  assert.equal(fresh.project, "fresh");
  const entries = readFileSync(fresh.path, "utf8").trim().split("\n").map(JSON.parse);
  assert.equal(entries[0].id, fresh.id);
  assert.ok(!entries.some((entry) => entry.type === "message"), "Creation does not need a chat turn.");
  const { openRegistry } = await import(pathToFileURL(join(source, "registry.mjs")).href);
  function archivedAt() {
    const store = openRegistry({ file: join(env.PI_PROJECTS_DIR, "durable-board.sqlite") });
    try { return store.project("fresh").archivedAt; }
    finally { store.close(); }
  }
  await prompt("/project close", "--session", fresh.path);
  assert.equal(typeof archivedAt(), "number");
  await prompt("/project reopen fresh");
  assert.equal(archivedAt(), null);
  await prompt("/project new separate");
  const [separate] = JSON.parse(board("--json", "--project=separate"));
  assert.notEqual(separate.id, fresh.id);

  const projectDir = join(scratch, "another checkout");
  mkdirSync(projectDir);
  const transcript = join(scratch, "session.jsonl");
  const id = randomUUID();
  const timestamp = new Date().toISOString();
  writeFileSync(transcript, [
    { type: "session", version: 3, id, timestamp, cwd: projectDir },
    { type: "session_info", id: "1234abcd", parentId: null, timestamp, name: "Portable chat" },
  ].map((entry) => JSON.stringify(entry)).join("\n") + "\n");
  await prompt("/project create release", "--session", transcript);
  const rows = JSON.parse(board("--json", "--project=release"));
  assert.equal(rows.length, 1, "A project-scoped board excludes other chats.");
  assert.equal(rows[0].id, id, "The original chat was loaded, not forked.");
  assert.match(board("--project=release"), /^Pi Projects · release/);
  assert.match(board(), /^Pi Projects · All chats/);
  assert.ok(JSON.parse(board("--json")).some((row) => row.project === null), "Raw CLI output still includes standalone chats.");
  assert.equal(rows[0].title, "Portable chat");
  assert.equal(rows[0].block, null);
  assert.equal(rows[0].attached, false);
  assert.equal(realpathSync(rows[0].cwd), realpathSync(projectDir));
  assert.equal(realpathSync(rows[0].path), realpathSync(transcript));

  const standalone = join(scratch, "standalone.jsonl");
  const standaloneId = randomUUID();
  writeFileSync(standalone, JSON.stringify({ type: "session", version: 3, id: standaloneId, timestamp, cwd: scratch }) + "\n");
  await prompt("/project send release Standalone audit is ready.", "--session", standalone);
  const received = JSON.parse(board("--json"));
  assert.equal(received.find((row) => row.id === id).unreadHandoffs, 1);
  assert.equal(received.find((row) => row.id === standaloneId).project, null);
  await prompt("/project task Verify the preview rollout", "--session", transcript);
  const store = openRegistry({ file: join(env.PI_PROJECTS_DIR, "durable-board.sqlite") });
  try {
    assert.equal(store.project("fresh").archivedAt, null);
    assert.equal(store.project("fresh").coordinator, fresh.id);
    assert.deepEqual(store.list("fresh").map((row) => row.id), [fresh.id]);
    const tasks = store.work.tasks("release");
    assert.equal(tasks.length, 1);
    assert.equal(tasks[0].outcome, "Verify the preview rollout");
    assert.equal(tasks[0].status, "planned");
  } finally { store.close(); }
  run(cli, ["remove", source]);
  console.log("Installed the package; created, closed, and reopened a project without a chat turn; adopted a saved chat and delivered its handoff.");
} finally {
  rmSync(scratch, { recursive: true, force: true });
}
