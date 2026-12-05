// Optional integration smoke: node test/worker-lifecycle-smoke.mjs /absolute/path/to/Pi/cli.js /absolute/path/to/rex
// Starts its own Rex server and scripted localhost model, with an empty HOME and scratch SQLite/session state.
import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { dirname, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import { randomUUID } from "node:crypto";
import { openRegistry } from "../registry.mjs";

const [cli, rex] = process.argv.slice(2).map((path) => resolve(path));
assert.ok(cli && rex && existsSync(cli) && existsSync(rex), "Pass paths to the Pi CLI and Rex executable");
const tmp = realpathSync(mkdtempSync("/tmp/pi-worker-"));
const agent = join(tmp, "agent");
const endpoint = `unix://${tmp}/rex.sock`;
const sessions = join(tmp, "sessions");
const file = join(tmp, "state", "board.sqlite");
const extension = fileURLToPath(new URL("../projects.ts", import.meta.url));
const env = { HOME: tmp, XDG_CONFIG_HOME: tmp, XDG_STATE_HOME: tmp, PATH: `${tmp}:${dirname(process.execPath)}:/usr/bin:/bin`,
  TERM: "xterm-256color", PI_CODING_AGENT_DIR: agent, PI_PROJECTS_DIR: dirname(file), SMOKE_REX: rex, SMOKE_ENDPOINT: endpoint };
mkdirSync(agent); mkdirSync(sessions);
writeFileSync(join(tmp, "rex"), '#!/bin/sh\nexec "$SMOKE_REX" -S "$SMOKE_ENDPOINT" --autostart=false "$@"\n', { mode: 0o700 });
writeFileSync(join(tmp, "rex.lua"), "");
const db = openRegistry({ file });
const id = randomUUID();
const path = join(sessions, `${id}.jsonl`);
const header = { type: "session", version: 3, id, cwd: tmp, timestamp: new Date().toISOString() };
writeFileSync(path, JSON.stringify(header) + "\n");
db.createProject("smoke", { id, cwd: tmp, title: "Coordinator", path });
db.claim({ id, title: "Coordinator", path, cwd: tmp, pid: process.pid, owner: "seed" });
const task = db.work.saveTask(id, "seed", { title: "Verify", outcome: "Original task outcome" });
db.release(id, "seed");
const run = promisify(execFile);
const rx = (...args) => run(rex, ["-S", endpoint, "--autostart=false", ...args], { env, timeout: 5000 }).then(({ stdout }) => stdout);
const eventually = async (fn, why, timeout = 12000) => {
  const until = Date.now() + timeout;
  do { const value = await fn(); if (value) return value; await delay(120); } while (Date.now() < until);
  throw new Error(why);
};
const users = (file) => readFileSync(file, "utf8").trim().split("\n").map(JSON.parse)
  .filter((e) => e.message?.role === "user").map((e) => e.message.content);
const requests = [];
const worker = (title) => db.list("smoke").find((r) => r.title === title);
const answer = "Use the preview only. Keep the original access.";
const followUp = "Recheck the same preview.";
const model = createServer(async (req, res) => {
  try {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const data = JSON.parse(Buffer.concat(chunks));
    const last = data.messages.at(-1);
    const messageText = (content) => typeof content === "string" ? content : content?.map((b) => b.text).join("") ?? "";
    const text = data.messages.filter((m) => m.role === "user").map((m) => messageText(m.content))
      .findLast((text) => !text.startsWith("Project worker reports")) ?? "";
    const tools = (data.tools ?? []).map((t) => t.function.name);
    requests.push({ text, tools, role: last.role });
    let content = "Settled normally.";
    let call;
    if (last.role === "user") {
      if (text.includes('"handback"')) content = '{"decision":"notify","reason":"verification"}';
      else if (text === "Dispatch verification" || text === "Dispatch question") {
        const verification = text === "Dispatch verification";
        call = ["project_delegate", { task: task.id, title: verification ? "Verification worker" : "Question worker",
          brief: verification ? "Perform verification" : "Ask the blocker", access: "read-only" }];
      } else if (text === "Relay the approved decision") {
        const w = worker("Question worker");
        call = ["project_answer", { worker: w.id, question: w.reportId, answer }];
      } else if (text === "Perform verification") call = ["project_report", { state: "ready", note: "Verification passed." }];
      else if (text === "Ask the blocker") call = ["project_report", { state: "needs-you", note: "Which environment?" }];
      else if (text.includes(answer)) call = ["project_report", { state: "done", note: "Preview checked after the answer." }];
      else if (text.includes(followUp)) call = ["project_report", { state: "done", note: "Recheck passed." }];
      else if (text === "Manual turn") call = ["project_report", { state: "ready", note: "Manual continuation remains open." }];
    }
    const chunk = (delta, finish_reason = null) => `data: ${JSON.stringify({ id: "mock", object: "chat.completion.chunk", created: 1,
      model: "test", choices: [{ index: 0, delta, finish_reason }] })}\n\n`;
    res.writeHead(200, { "Content-Type": "text/event-stream" });
    const delta = call ? { tool_calls: [{ index: 0, type: "function", id: `call_${requests.length}`,
      function: { name: call[0], arguments: JSON.stringify(call[1]) } }] } : { content };
    res.end(chunk({ role: "assistant", ...delta }) + chunk({}, call ? "tool_calls" : "stop") + "data: [DONE]\n\n");
  } catch (err) { res.writeHead(500); res.end(String(err)); }
});
let rexLog = "", server, coordinator;
try {
  model.listen(0, "127.0.0.1");
  await once(model, "listening");
  writeFileSync(join(agent, "models.json"), JSON.stringify({ providers: { fixture: { api: "openai-completions",
    baseUrl: `http://127.0.0.1:${model.address().port}/v1`, apiKey: "mock-key", models: [{ id: "test", name: "Test" }] } } }));
  writeFileSync(join(agent, "settings.json"), JSON.stringify({ defaultProvider: "fixture", defaultModel: "test" }));
  // Some Pi builds resolve Rex directly rather than looking at our PATH wrapper.
  // Also serve its default socket under this test's HOME, never the user's HOME.
  const local = process.platform === "darwin" ? join(tmp, "Library", "Application Support", "rex", "server.sock") : undefined;
  if (local) mkdirSync(dirname(local), { recursive: true });
  server = spawn(rex, ["server", "run", "--listen", endpoint, ...(local ? ["--extra-listen", `unix://${local}`] : []),
    "--state-dir", join(tmp, "rex-state"), "--restore=false", "--log-level", "warn", "--config", join(tmp, "rex.lua")],
    { env, cwd: tmp, stdio: ["ignore", "pipe", "pipe"] });
  for (const stream of [server.stdout, server.stderr]) stream.on("data", (chunk) => { rexLog += chunk; });
  await eventually(() => existsSync(join(tmp, "rex.sock")), "Scratch Rex socket not ready");
  const created = JSON.parse(await rx("new", "smoke-origin", "-c", tmp, "--shell=none", "--json", "--", process.execPath, cli,
    "--offline", "--no-approve", "--no-mcp", "--no-skills", "-e", extension, "--agent-dir", agent,
    "--session-dir", sessions, "--session", path));
  coordinator = created.initial_windows[0].block_ids[0];
  const capture = (block = coordinator) => rx("capture", "-b", block, "--trim", "--unwrap");
  const shown = (text, block) => eventually(async () => (await capture(block)).includes(text), `Expected UI: ${text}`);
  const key = (name, block = coordinator) => rx("send", "-s", block, "-b", block, name === "enter" ? "\x1b[13u" : name);
  const send = async (text, block = coordinator) => {
    await rx("send", "-b", block, text);
    await delay(180); // Let Pi's TUI split the paste and the submit key.
    await key("enter", block);
  };
  await eventually(() => db.get(id)?.live, "Coordinator did not attach");
  await send("/project notifications on ");
  await shown("Enable project completion reviews?");
  await key("enter");
  await shown("Project completion reviews enabled");
  await send("Dispatch verification");
  const verified = await eventually(() => {
    const row = worker("Verification worker");
    return !row?.attached && row?.reportNote === "Verification passed." && row;
  }, "Verification worker did not report and quit");
  assert.ok(users(verified.path).length);
  assert.match(readFileSync(verified.path, "utf8"), /Settled normally/);
  await shown("reported verification worth reviewing");
  assert.equal(requests.filter(({ text }) => text.includes('"handback"')).length, 1);
  console.log("Verified: worker quit with committed transcript; exactly one idle-parent review without another user prompt.");

  await send("Dispatch question");
  const questioned = await eventually(() => {
    const row = worker("Question worker");
    return !row?.attached && row?.reportState === "needs-you" && row;
  }, "Question worker did not save its question and quit");
  await send("Relay the approved decision");
  await shown(answer);
  await shown("y Approve");
  await key("y");
  await eventually(() => {
    const row = db.get(questioned.id);
    return row?.reportState === "done" && !row.attached;
  }, "Approved answer failed to resume, report, and quit");
  assert.equal(db.get(questioned.id).path, questioned.path);
  assert.equal(db.get(questioned.id).task, task.id);
  assert.equal(users(questioned.path).length, 2);
  assert.match(JSON.stringify(users(questioned.path)[1]), /Use the preview only/);
  const approved = requests.filter(({ text, role }) => text.includes(answer) && role === "user");
  assert.equal(approved.length, 1);
  assert.deepEqual(approved[0].tools.sort(), ["project_report", "read"]);
  console.log("Verified: approved closed question resumed exactly once with the original ID, transcript, task and tools, then quit.");

  await send("/projects smoke ");
  await shown("Question worker");
  await key("/");
  await send("Question worker");
  const reopened = await eventually(() => db.get(questioned.id)?.block, "Board Enter did not reopen the saved worker");
  assert.equal(users(questioned.path).length, 2);
  await send("Manual turn", reopened);
  await eventually(() => db.get(questioned.id)?.reportNote === "Manual continuation remains open.", "Manual turn didn't report");
  await delay(1200);
  assert.equal(users(questioned.path).length, 3);
  assert.ok(db.get(questioned.id).attached);
  assert.ok(db.get(id).attached);
  console.log("Verified: board Enter manually reopened the same worker without replay or autoquit; coordinator remained live.");

  const compose = async (text) => {
    await send(`/project continue ${verified.id} `);
    await shown("within original scope");
    await send(text);
    await shown("y Approve");
  };
  await compose(followUp);
  await key("\x1b");
  await shown("Continuation cancelled.");
  assert.equal(users(verified.path).length, 1);
  assert.equal(db.get(verified.id).attached, false);
  await compose(followUp);
  await key("y");
  await eventually(() => db.get(verified.id).reportNote === "Recheck passed." && !db.get(verified.id).attached,
    "Same-ID generic continuation did not settle and quit");
  assert.equal(users(verified.path).length, 2);
  assert.equal(db.get(verified.id).task, task.id);
  console.log("Verified: declined generic continuation had no effect; an explicitly approved follow-up ran in the same finished worker.");

  rmSync(join(agent, "models.json")); // Coordinator keeps its loaded model; a new worker cannot resolve one.
  await compose("Repeat only the original verification.");
  await key("y");
  await eventually(() => db.get(verified.id).resumePrompt?.includes("not sent"), "Missing auth was not surfaced for recovery");
  assert.equal(users(verified.path).length, 2);
  const readOnly = new DatabaseSync(file, { readOnly: true });
  try {
    const saved = readOnly.prepare("SELECT accepted, attachment FROM worker_resumes WHERE worker=? AND report=?")
      .get(verified.id, db.get(verified.id).reportId);
    assert.ok(saved?.attachment);
    assert.equal(saved.accepted, null);
  } finally { readOnly.close(); }
  console.log("Verified: no model auth left a recoverable attached worker and no accepted or replayed prompt.");
} catch (err) {
  console.error(err, db.list("smoke"), requests, rexLog);
  if (coordinator) console.error(await rx("capture", "-b", coordinator, "--trim", "--unwrap").catch(() => "No scratch coordinator pane"));
  throw err;
} finally {
  if (server?.exitCode === null) { server.kill("SIGTERM"); await once(server, "exit"); }
  model.closeAllConnections();
  model.close();
  db.close();
  rmSync(tmp, { recursive: true, force: true });
}
