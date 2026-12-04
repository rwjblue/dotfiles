// Optional integration smoke: node test/worker-lifecycle-smoke.mjs /absolute/path/to/Pi/cli.js /absolute/path/to/rex
// Starts its own Rex server and scripted localhost model, with an empty HOME and scratch SQLite/session state.
import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { dirname, join, resolve } from "node:path";
import { workerRequest } from "../durable-protocol.mjs";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import { randomUUID } from "node:crypto";
import { openRegistry } from "../registry.mjs";

const [cli, rex, pkg = fileURLToPath(new URL("../", import.meta.url))] = process.argv.slice(2).map(path => resolve(path));
assert.ok(cli && rex && existsSync(cli) && existsSync(rex), "Pass paths to the Pi CLI and Rex executable");
const tmp = realpathSync(mkdtempSync("/tmp/pi-worker-"));
const agent = join(tmp, "agent");
const endpoint = `unix://${tmp}/rex.sock`;
const sessions = join(tmp, "sessions");
const file = join(tmp, "state", "durable-board.sqlite");
const extension = join(pkg, "projects.ts");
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
const inspect = worker => workerRequest(file, { op: "inspect", worker });
const history = worker => workerRequest(file, { op: "history", worker, after: 0 });
const requests = [];
const stalled = new Set();
const reviewAfterDetach = Promise.withResolvers();
const worker = (title) => db.list("smoke").find((r) => r.title === title);
const answer = "Use the preview only. Keep the original access.";
const followUp = "Recheck the same preview.";
const approvedContent = "exact allowed text\n".repeat(240) + "end of exact approval";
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
    requests.push({ text, tools, role: last.role, messages: data.messages });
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
      else if (text === "Terminal question") call = ["project_report", { state: "needs-you", note: "Choose from the terminal?" }];
      else if (text === "Dispatch writable") call = ["project_delegate", { task: task.id, title: "Writable worker",
        brief: "Write approved fixture", access: "write" }];
      else if (text === "Dispatch coordinator-reviewed") call = ["project_delegate", { task: task.id, title: "Reviewed worker",
        brief: "Write reviewed fixture", access: "reviewed", reviewInstructions: "Allow only the one write to reviewed.txt." }];
      else if (text === "Write reviewed fixture") call = ["write", { path: "reviewed.txt", content: "reviewed once" }];
      else if (text.startsWith('{"mission":"Write reviewed fixture"')) {
        assert.deepEqual(tools, []);
        assert.deepEqual(JSON.parse(text).proposedAction, { tool: "write", arguments: { path: "reviewed.txt", content: "reviewed once" } });
        await reviewAfterDetach.promise;
        content = '{"decision":"allow","reason":"Exact reviewed scratch write."}';
      }
      else if (text === "Write approved fixture") call = ["write", { path: "allowed.txt", content: approvedContent }];
      else if (text === "Write denied fixture") call = ["write", { path: "denied.txt", content: "not authorized" }];
      else if (text === "Deny the pending write") {
        const w = worker("Writable worker");
        call = ["project_decide", { worker: w.id, question: w.reportId, allow: false }];
      }
      else if (text === "Read with steer") call = ["read", { path: "allowed.txt" }];
      else if (text === "Stream tool output") call = ["bash", { command: "printf 'tool chunk\\n'; sleep 2; printf 'tool finished\\n'" }];
      else if (text === "Offline handback") call = ["project_report", { state: "done", note: "Offline handback unique text." }];
    }
    const chunk = (delta, finish_reason = null) => `data: ${JSON.stringify({ id: "mock", object: "chat.completion.chunk", created: 1,
      model: "test", choices: [{ index: 0, delta, finish_reason }] })}\n\n`;
    res.writeHead(200, { "Content-Type": "text/event-stream" });
    const delta = call ? { tool_calls: [{ index: 0, type: "function", id: `call_${requests.length}`,
      function: { name: call[0], arguments: JSON.stringify(call[1]) } }] } : { content };
    if (last.role === "user" && ["Stop streaming turn", "Steer expires", "Read with steer"].includes(text)) {
      res.write(chunk({ role: "assistant", content: "First streaming chunk..." }));
      stalled.add(res);
      res.on("close", () => stalled.delete(res));
      if (text === "Stop streaming turn") return;
      await delay(1300);
      stalled.delete(res);
      res.end(chunk(delta) + chunk({}, call ? "tool_calls" : "stop") + "data: [DONE]\n\n");
    } else res.end(chunk({ role: "assistant", ...delta }) + chunk({}, call ? "tool_calls" : "stop") + "data: [DONE]\n\n");
  } catch (err) { res.writeHead(500); res.end(String(err)); }
});
let rexLog = "", hostLog = "", server, host, coordinator, reopened;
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
  host = spawn(process.execPath, [join(pkg, "durable", "host.mjs"), file],
    { cwd: tmp, env, stdio: ["ignore", "pipe", "pipe"] });
  for (const stream of [host.stdout, host.stderr]) stream.on("data", chunk => { hostLog += chunk; });
  await eventually(() => hostLog.includes("host ready"), "Scratch worker host not ready");
  const startCoordinator = async label => JSON.parse(await rx("new", label, "-c", tmp, "--shell=none", "--json", "--", process.execPath, cli,
    "--offline", "--no-approve", "--no-mcp", "--no-skills", "-e", extension, "--agent-dir", agent,
    "--session-dir", sessions, "--session", path));
  const created = await startCoordinator("smoke-origin");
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
  const beforeDispatch = await rx("session", "inspect", "--json", "--", created.session_id);
  await send("Dispatch question");
  const questioned = await eventually(() => {
    const row = worker("Question worker");
    return !row?.attached && row?.reportState === "needs-you" && row;
  }, "Question worker did not park");
  assert.equal(questioned.path, null);
  assert.ok((await inspect(questioned.id)).question);
  const initial = JSON.parse(await rx("session", "inspect", "--json", "--", created.session_id));
  const before = JSON.parse(beforeDispatch);
  assert.equal(initial.active_window_id, before.active_window_id, "dispatch does not change focus");
  assert.ok(!JSON.stringify(initial).includes("Question worker"), "background dispatch made a Rex tab");
  await send("Relay the approved decision");
  await shown(answer);
  await shown("y Approve");
  await key("y");
  await eventually(async () => !(await inspect(questioned.id)).run, "Approved answer did not settle the same worker");
  assert.equal(requests.filter(({ text }) => text === "Ask the blocker").length >= 2, true);
  assert.deepEqual(requests.find(({ text }) => text === "Ask the blocker").tools.sort(), ["project_report", "read"]);
  assert.equal(JSON.stringify(await history(questioned.id)).split(answer).length - 1, 1);
  const calls = requests.length;

  async function boardOpen(row = questioned) {
    await send("/projects smoke ");
    await shown("Projects / smoke");
    await key("0");
    await key("/");
    await shown("Find:");
    await send(row.title);
    return eventually(() => db.get(row.id)?.block, "Board Enter did not open Durable client");
  }
  reopened = await boardOpen();
  await shown("Which environment?", reopened);
  await shown("Projects · Question worker", reopened);
  assert.equal(requests.length, calls, "board Enter and catch-up are read-only");
  await delay(500);
  if ((await capture()).includes("Projects / smoke")) await key("\x1b");
  await key("\x04", reopened);
  await eventually(() => !db.get(questioned.id)?.attached, "Client did not detach");

  reopened = await boardOpen();
  await shown("Projects · Question worker", reopened);
  assert.equal(requests.length, calls, "reopen must not send");
  await send("Manual turn", reopened);
  await eventually(() => db.get(questioned.id)?.reportNote === "Manual continuation remains open.", "Client turn didn't report");
  await shown("Settled normally.", reopened);
  assert.equal(db.get(questioned.id).attached, true);
  console.log("Verified background dispatch, exact coordinator answer, board Enter, replay, detach and same-ID reopen, and terminal send in scratch Rex.");

  const settled = id => eventually(async () => !(await inspect(id)).run, "Worker did not settle");
  await settled(questioned.id);
  await send("Terminal question", reopened);
  await shown("Choose from the terminal?", reopened);
  await send("/answer From the terminal", reopened);
  await shown("Answer: From the terminal", reopened);
  await key("y", reopened);
  await settled(questioned.id);
  assert.equal(JSON.stringify(await history(questioned.id)).split("Human answer in the original worker scope:\\nFrom the terminal").length - 1, 1);

  await send("Steer expires", reopened);
  await shown("First streaming chunk...", reopened);
  await send("/steer Never sent to the provider", reopened);
  await shown("expired; not sent", reopened);
  await send("/follow-up Explicit resend", reopened);
  await eventually(() => requests.some(({ text }) => text === "Explicit resend"), "Explicit follow-up did not start");
  assert.ok(!requests.some(({ text }) => text === "Never sent to the provider"));
  await settled(questioned.id);
  await send("Stop streaming turn", reopened);
  await shown("First streaming chunk...", reopened);
  const liveRun = (await inspect(questioned.id)).run;
  await key("\x04", reopened);
  await eventually(() => !db.get(questioned.id).attached, "Stop test client did not detach");
  assert.equal((await inspect(questioned.id)).run, liveRun, "detach must not stop a running model");
  reopened = await boardOpen();
  await shown("First streaming chunk...", reopened);
  assert.equal((await inspect(questioned.id)).run, liveRun);
  await delay(500);
  if ((await capture()).includes("Projects / smoke")) await key("\x1b");
  await send("/stop", reopened);
  await shown("Stop the current run", reopened);
  await key("y", reopened);
  await settled(questioned.id);
  await eventually(() => !stalled.size, "Stop did not abort SSE");
  console.log("Verified terminal answer, streaming, not-sent steer expiry, explicit resend and scoped Stop.");

  await send("Dispatch writable");
  await shown("Writable worker");
  assert.equal(worker("Writable worker"), undefined, "writable dispatch must wait for approval");
  await key("y");
  const writable = await eventually(() => {
    const row = worker("Writable worker");
    return row?.reportState === "needs-you" && row;
  }, "Writable worker did not park at tool");
  assert.equal(existsSync(join(tmp, "allowed.txt")), false, "no write before exact approval");
  reopened = await boardOpen(writable);
  await delay(500);
  if ((await capture()).includes("Projects / smoke")) await key("\x1b");
  await send("/allow", reopened);
  await shown("PgDn review", reopened);
  await key("y", reopened);
  assert.equal(existsSync(join(tmp, "allowed.txt")), false, "cannot approve before the entire command is reviewed");
  await eventually(async () => {
    if ((await capture(reopened)).includes("y confirm")) return true;
    await key("\x1b[6~", reopened);
    return false;
  }, "Could not page through the exact approval");
  await shown("end of exact approval", reopened);
  await key("y", reopened);
  await settled(writable.id);
  assert.equal(readFileSync(join(tmp, "allowed.txt"), "utf8"), approvedContent);
  await send("Write denied fixture", reopened);
  await shown("Needs approval: write", reopened);
  await send("/allow", reopened);
  await shown("denied.txt", reopened);
  await send("Deny the pending write");
  await shown("Deny exact tool call");
  await shown("denied.txt");
  await key("y");
  await settled(writable.id);
  await key("y", reopened);
  await shown("changed", reopened);
  assert.equal(existsSync(join(tmp, "denied.txt")), false);
  await send("Read with steer", reopened);
  await shown("First streaming chunk...", reopened);
  await send("/steer Exact steer at the read boundary", reopened);
  await settled(writable.id);
  assert.match(JSON.stringify(await history(writable.id)), /Exact steer at the read boundary/);

  await send("Stream tool output", reopened);
  await shown("Needs approval: bash", reopened);
  await send("/allow", reopened);
  await shown("tool finished", reopened);
  await key("y", reopened);
  await shown("Tool bash (running): tool chunk", reopened);
  await settled(writable.id);
  assert.match(JSON.stringify(await history(writable.id)), /tool finished/);

  await key("\x04");
  await eventually(() => !db.get(id).attached, "Coordinator did not close");
  await send("Offline handback", reopened);
  await eventually(() => db.get(writable.id)?.reportNote === "Offline handback unique text.", "Handback missing from board");
  await settled(writable.id);
  await delay(200);
  const savedReports = db.durable.reports(id).filter(r => r.note === "Offline handback unique text.");
  assert.equal(savedReports.length, 1);
  const newPane = await startCoordinator("reopen-coordinator");
  coordinator = newPane.initial_windows[0].block_ids[0];
  await eventually(() => db.get(id)?.block === coordinator, "Coordinator did not reopen");
  const next = requests.length;
  await delay(200);
  assert.equal(requests.length, next, "coordinator reopened without work");
  await send("Check unseen handback");
  const sent = await eventually(() => requests.find(r => r.text === "Check unseen handback"), "No next user turn");
  assert.equal(JSON.stringify(sent.messages).split("Offline handback unique text.").length - 1, 1);
  await eventually(() => db.get(id)?.state === "ready", "First coordinator turn did not settle");
  await send("One more coordinator turn");
  await eventually(() => requests.some(r => r.text === "One more coordinator turn") && db.get(id)?.state === "ready", "Second coordinator turn did not settle");
  const receipts = readFileSync(path, "utf8").trim().split("\n").map(JSON.parse)
    .filter(entry => entry.type === "custom_message" && entry.details?.reports?.includes(savedReports[0].report));
  assert.equal(receipts.length, 1);
  console.log("Verified separate dispatch/tool approvals and denial, applied steer at tool boundary, and one handback while the coordinator was closed, delivered next turn.");

  await send("Dispatch coordinator-reviewed");
  await shown("Coordinator-reviewed:");
  assert.equal(worker("Reviewed worker"), undefined);
  await key("i");
  await shown("Review instructions");
  await key("\x1b");
  await shown("y Approve launch");
  await key("y");
  const reviewed = await eventually(() => {
    const row = worker("Reviewed worker");
    return row?.decision?.state === "reviewing" && row;
  }, "Host did not begin a background review");
  assert.equal(reviewed.attached, false);
  assert.equal(existsSync(join(tmp, "reviewed.txt")), false);
  await key("\x04");
  await eventually(() => !db.get(id).attached, "Coordinator did not detach from review test");
  reviewAfterDetach.resolve();
  await eventually(() => db.get(reviewed.id).decision?.state === "allowed" && existsSync(join(tmp, "reviewed.txt")), "Background review did not apply");
  await settled(reviewed.id);
  assert.equal(readFileSync(join(tmp, "reviewed.txt"), "utf8"), "reviewed once");
  assert.equal(requests.filter(request => request.text.startsWith('{"mission":"Write reviewed fixture"')).length, 1);
  assert.doesNotMatch(readFileSync(path, "utf8"), /Exact reviewed scratch write/);
  console.log("Verified a tool-free background review, explicitly opted in at dispatch, completed with no coordinator or worker tab attached.");
} catch (err) {
  console.error(err, db.list("smoke"), requests.map(({ text, role, tools }) => ({ text, role, tools })), rexLog, hostLog);
  if (reopened) console.error(await rx("capture", "-b", reopened, "--trim", "--unwrap").catch(() => "No worker pane"));
  if (coordinator) console.error(await rx("capture", "-b", coordinator, "--trim", "--unwrap").catch(() => "No scratch coordinator pane"));
  throw err;
} finally {
  reviewAfterDetach.resolve();
  if (host?.exitCode === null && host.signalCode === null) { host.kill("SIGTERM"); await once(host, "exit"); }
  if (server?.exitCode === null) { server.kill("SIGTERM"); await once(server, "exit"); }
  model.closeAllConnections();
  model.close();
  db.close();
  rmSync(tmp, { recursive: true, force: true });
}
