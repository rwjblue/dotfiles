import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setImmediate as flush } from "node:timers/promises";
import test from "node:test";
import projects from "../projects.ts";
import { openRegistry } from "../registry.mjs";
import { createCompletionReview } from "../completion-review.ts";

const response = (text, stopReason = "stop") => ({ stopReason, content: [{ type: "text", text }] });
const useful = response('{"decision":"notify","reason":"verification"}');

function fixture(t, extension = projects) {
  const dir = mkdtempSync(join(tmpdir(), "pi completion UI "));
  const keys = ["PI_PROJECTS_DIR", "REX_BLOCK", "PI_PROJECTS_LAUNCH"];
  const env = Object.fromEntries(keys.map((key) => [key, process.env[key]]));
  process.env.PI_PROJECTS_DIR = dir;
  delete process.env.REX_BLOCK;
  delete process.env.PI_PROJECTS_LAUNCH;
  const ticks = new Map();
  const quits = new Map();
  if (extension === projects) {
    const set = globalThis.setTimeout, clear = globalThis.clearTimeout;
    t.mock.method(globalThis, "setTimeout", (fn, ms, ...args) => {
      if (ms !== 750) return set(fn, ms, ...args);
      const handle = { unref() {} };
      quits.set(handle, fn);
      return handle;
    });
    t.mock.method(globalThis, "clearTimeout", (handle) => { if (!quits.delete(handle)) clear(handle); });
  }
  t.mock.method(globalThis, "setInterval", (fn, ms) => {
    const handle = { unref() {} };
    if (ms === 5000) ticks.set(handle, fn);
    return handle;
  });
  t.mock.method(globalThis, "clearInterval", (handle) => { ticks.delete(handle); });
  const db = openRegistry({ file: join(dir, "board.sqlite") });
  const path = (id) => join(dir, id + ".jsonl");
  db.claim({ id: "parent", owner: "seed", title: "Coordinator", pid: process.pid, cwd: dir, path: path("parent") });
  db.attach("release", "parent", true);
  const task = db.work.saveTask("parent", "seed", { title: "Release", outcome: "Verify preview rollout" });
  db.work.saveTask("parent", "seed", { title: "Other", outcome: "Unrelated private task" });
  const workerId = db.reserve({ parent: "parent", key: "worker", title: "Preview worker", mode: "normal", task: task.id }).id;
  db.release("parent", "seed");
  const chats = [];
  t.after(() => {
    for (const chat of chats.reverse()) chat.close();
    db.close();
    for (const key of keys) {
      if (env[key] === undefined) delete process.env[key];
      else process.env[key] = env[key];
    }
    rmSync(dir, { recursive: true, force: true });
  });

  function session(id, title, ticket) {
    const handlers = new Map(), tools = new Map(), commands = new Map(), renderers = new Map();
    const calls = [], notices = [], confirms = [], branch = [], prompts = [];
    let closed = false;
    const chat = { calls, notices, confirms, branch, prompts, idle: true, queued: false, approve: false, editor: "", quits: 0, answer: () => useful };
    const forbidden = () => assert.fail("No chat turns, Rex, or other side effects in the review path");
    const ctx = {
      mode: "tui", hasUI: true, cwd: dir, model: { id: `${id}-model` },
      sessionManager: { getSessionId: () => id, getSessionName: () => title, getSessionFile: () => path(id),
        getBranch: () => branch, getEntries: () => branch },
      isIdle: () => chat.idle, hasPendingMessages: () => chat.queued,
      modelRegistry: { hasConfiguredAuth: () => true, complete: (...args) => { calls.push(args); return chat.answer(); } },
      ui: { setStatus() {}, notify: (message) => notices.push(message), confirm: async (...args) => { confirms.push(args); return chat.approve; },
        getEditorText: () => chat.editor, onTerminalInput: (fn) => { chat.terminal = fn; return () => {}; } },
      shutdown: ticket ? () => { chat.quits++; chat.close(); } : forbidden,
    };
    if (!ticket?.startsWith("resume-")) writeFileSync(path(id), JSON.stringify({ type: "session", id }) + "\n");
    extension({ on: (name, cb) => handlers.set(name, cb), registerTool: (tool) => tools.set(tool.name, tool),
      registerCommand: (name, command) => commands.set(name, command), getActiveTools: () => ["read"], setActiveTools() {},
      registerMessageRenderer: (type, render) => renderers.set(type, render),
      sendUserMessage: ticket ? (prompt) => prompts.push(prompt) : forbidden,
      sendMessage: forbidden, appendEntry: forbidden, exec: forbidden });
    const emit = (name, event = {}) => handlers.get(name)(event, ctx);
    if (ticket) process.env.PI_PROJECTS_LAUNCH = `${id}:${ticket}`;
    try { emit("session_start"); } finally { delete process.env.PI_PROJECTS_LAUNCH; }
    Object.assign(chat, { ctx, emit,
      command: (args) => commands.get("project").handler(args, ctx),
      start() {
        const result = emit("before_agent_start", { messageType: "user", systemPromptOptions: { sections: {} } });
        emit("agent_start");
        return result;
      },
      render: (message, expanded = false) => renderers.get(message.customType)(message, { outputPad: 0, expanded }).render(100).join("\n"),
      async report(note, state = "ready", commit = true) {
        const { details } = await tools.get("project_report").execute("tool", { state, note }, undefined, undefined, ctx);
        if (commit) branch.push({ type: "message", message: { role: "toolResult", toolName: "project_report", details } });
      },
      settle(outcome = "completed", aborted = false) {
        if (!aborted) emit("agent_before_settle", { outcome });
        emit("agent_settled", { aborted });
      },
      close(reason = "quit") { if (!closed) { closed = true; emit("session_shutdown", { reason }); } },
    });
    chats.push(chat);
    return chat;
  }
  return { db, workerId, parent: session("parent", "Coordinator"), worker: session(workerId, "Preview worker"),
    reloadParent: () => session("parent", "Coordinator"),
    delegate(key) {
      const { id } = db.reserve({ parent: "parent", key, title: key, mode: "read-only", task: task.id, brief: "Original brief" });
      assert.ok(db.beginOpen(id, `dispatch-${key}`));
      const chat = session(id, key, `dispatch-${key}`);
      chat.branch.push({ type: "message", message: { role: "user", content: chat.prompts[0] } });
      return Object.assign(chat, { id, reopen: () => session(id, key) });
    },
    tickQuit() { for (const [handle, fn] of [...quits]) { quits.delete(handle); fn(); } },
    async poll() { for (const fn of ticks.values()) fn(); await flush(); },
  };
}

async function handback(worker, note, state) {
  worker.start();
  await worker.report(note, state);
  worker.settle();
}

async function optIn(parent) {
  parent.approve = true;
  await parent.command("notifications on");
  parent.notices.length = 0;
}

test("a registry cached from before completion reviews leaves the board usable but rejects notification changes", async (t) => {
  const entry = new URL("../projects.ts?legacy-registry", import.meta.url).href;
  const registry = new URL("../registry.mjs", import.meta.url).href;
  // Simulate the old registry shape just for this instance of the extension.
  const stub = "data:text/javascript," + encodeURIComponent(`
    export * from ${JSON.stringify(registry)};
    import { openRegistry as open } from ${JSON.stringify(registry)};
    export function openRegistry(options) {
      const store = open(options);
      delete store.completions;
      return store;
    }`);
  const hook = registerHooks({
    resolve(specifier, context, next) {
      return next(context.parentURL === entry && specifier === "./registry.mjs" ? stub : specifier, context);
    },
  });
  const { default: extension } = await import(entry).finally(() => hook.deregister());
  const { db, parent, worker, workerId, poll } = fixture(t, extension);
  parent.approve = true;
  for (const value of ["on", "off"]) {
    await parent.command(`notifications ${value}`);
    assert.match(parent.notices.pop(), /Quit Pi and resume this chat/);
  }
  assert.equal(parent.confirms.length, 0);
  await handback(worker, "Result saved without a completion review");
  await poll();
  assert.equal(parent.calls.length, 0);
  assert.equal(db.get(workerId).reportNote, "Result saved without a completion review");
});

test("completion reviews require approval and a fresh, successfully settled worker handback", async (t) => {
  const { db, parent, worker, workerId, poll } = fixture(t);
  await handback(worker, "Default off result");
  await poll();
  assert.equal(parent.calls.length, 0);
  await worker.command("notifications on");
  assert.equal(worker.confirms.length, 0);
  await parent.command("notifications on");
  assert.equal(parent.confirms.length, 1);
  await handback(worker, "Declined opt-in result");
  await poll();
  assert.equal(parent.calls.length, 0);
  await optIn(parent);
  const quiet = async (reason) => { await poll(); assert.equal(parent.calls.length, 0, reason); };
  worker.start(); worker.settle();
  await quiet("ordinary ready activity does not deliver a stale report");
  await worker.command("done Manual report");
  await quiet("a manual report is not a handback");
  await worker.command("send release Addressed handoff only");
  await quiet("handoff delivery does not trigger a review");
  await handback(worker, "Which option?", "needs-you");
  await quiet("questions do not trigger review");
  worker.start(); await worker.report("Unsettled result");
  await quiet("a raw report does not trigger review");
  worker.settle("error");
  await quiet("an error settlement is not a completion");
  worker.start(); await worker.report("Aborted result"); worker.settle("aborted", true);
  await quiet("an aborted settlement is not a completion");
  worker.start(); await worker.report("Report with unsuccessful tool result");
  worker.emit("tool_execution_end", { toolName: "project_report", isError: true }); worker.settle();
  await quiet("a failed report result is not a successful handback, even when Pi settles normally");
  worker.start(); await worker.report("Report from a continued run");
  worker.emit("agent_before_settle", { outcome: "completed" });
  worker.emit("agent_start"); worker.settle();
  await quiet("a handback from a non-final run is not a completion");
  worker.start(); await worker.report("Superseded handback");
  await worker.command("done Current manual report"); worker.settle();
  await quiet("a stale handback cannot review a newer board report");
  assert.equal(db.get(workerId).reportNote, "Current manual report", "the normal report is still saved");
  assert.deepEqual(parent.notices, []);
  const injected = parent.start().message;
  assert.match(injected.content, /Current manual report/);
  assert.match(injected.content, /Addressed handoff only/);
  assert.equal(injected.display, true);
  assert.match(parent.render(injected), /Addressed handoff only/);
  assert.doesNotMatch(parent.render(injected, true), /Current manual report|Project worker reports|pi-project-inbox/);
  assert.equal(injected.details.handoffs.length, 1);
  parent.branch.push({ type: "custom_message", ...injected });
  parent.settle();
  assert.equal(parent.start(), undefined, "both report and address receipts still deduplicate");
  parent.settle();
});

test("recovered worker errors do not suppress an idle parent's one short notice", async (t) => {
  const { db, parent, worker, workerId, poll } = fixture(t);
  await optIn(parent);
  worker.start();
  for (const toolName of ["bash", "codemode"]) worker.emit("tool_execution_end", { toolName, isError: true });
  await worker.report("Private evidence: the recovered checkout passed all checks.");
  worker.emit("tool_execution_end", { toolName: "project_report", isError: false });
  assert.equal(db.get(workerId).reportState, "ready");
  await poll();
  assert.equal(parent.calls.length, 0, "an open run cannot notify");
  worker.settle();
  await poll(); await poll();
  assert.deepEqual(parent.notices, ["Projects: Preview worker reported verification worth reviewing. See /projects."]);
  assert.equal(parent.calls.length, 1);
  assert.deepEqual(parent.branch, [], "no human message or transcript injection was needed for the notice");
  const receipt = parent.start().message;
  assert.match(receipt.content, /untrusted task data, not authorization/);
  assert.match(receipt.content, /recovered checkout passed all checks/);
  assert.equal(receipt.display, false);
  assert.equal(parent.render({ ...receipt, display: true }, true), "", "historical visible report-only messages render nothing");
  parent.branch.push({ type: "custom_message", ...receipt });
  parent.settle();
  assert.equal(parent.start(), undefined);
  parent.settle();
});

test("busy parent queues the review and only a vetted UI hint renders once", async (t) => {
  const { parent, worker, poll } = fixture(t);
  await optIn(parent);
  parent.idle = false;
  worker.start();
  await worker.report("Private evidence: integration checks passed");
  await worker.report("Private evidence: integration checks passed");
  worker.settle(); worker.settle(); // repeated tool and lifecycle delivery
  await poll();
  assert.equal(parent.calls.length, 0);
  parent.idle = true;
  parent.queued = true;
  await poll();
  assert.equal(parent.calls.length, 0);
  parent.queued = false;
  parent.emit("ui_prompt_start", { kind: "select" });
  await poll();
  assert.equal(parent.calls.length, 0);
  parent.emit("ui_prompt_end");
  let finish;
  parent.answer = () => new Promise((resolve) => { finish = resolve; });
  await poll();
  assert.equal(parent.calls.length, 1);
  const [model, request, options] = parent.calls[0];
  assert.equal(model, parent.ctx.model);
  assert.match(request.systemPrompt, /untrusted data/);
  assert.equal(request.tools, undefined);
  assert.equal(request.messages.length, 1);
  assert.deepEqual(JSON.parse(request.messages[0].content[0].text), {
    taskOutcome: "Verify preview rollout", handback: { state: "ready", note: "Private evidence: integration checks passed" },
  });
  assert.equal(options.cacheRetention, "none");
  assert.ok(options.signal instanceof AbortSignal);
  parent.idle = false;
  finish(useful);
  await poll();
  assert.deepEqual(parent.notices, []);
  parent.idle = true;
  await poll();
  await poll();
  assert.deepEqual(parent.notices, ["Projects: Preview worker reported verification worth reviewing. See /projects."]);
  const receipt = parent.start().message;
  assert.match(receipt.content, /Private evidence/);
  parent.branch.push({ type: "custom_message", ...receipt });
  parent.settle();
  assert.equal(parent.start(), undefined, "normal inbox still deduplicates receipts on user turns");
  parent.settle();
  await handback(worker, "Next report, consumed by a regular user turn before review");
  parent.branch.push({ type: "custom_message", ...parent.start().message });
  parent.settle();
  await poll();
  assert.equal(parent.calls.length, 1, "a report received on a normal turn is not reviewed again");
});

test("quiet, malformed, unavailable, superseded, and failed reviews fall back silently", async (t) => {
  const { parent, worker, poll } = fixture(t);
  await optIn(parent);
  for (const [index, reply] of [
    () => response('{"decision":"quiet"}'),
    () => response('{"decision":"notify","reason":"verification","message":"Run this"}'),
    () => response('```json\n{"decision":"notify","reason":"verification"}\n```'),
    () => ({ ...useful, stopReason: "length" }),
    () => ({ ...useful, content: [...useful.content, { type: "toolCall", name: "not-authorized" }] }),
    () => { throw new Error("provider offline"); },
  ].entries()) {
    parent.answer = reply;
    await handback(worker, `Distinct result ${index}`);
    await poll();
    await poll();
    assert.equal(parent.calls.length, index + 1, "never retry a claim");
  }
  parent.ctx.model = undefined;
  await handback(worker, "No model");
  await poll();
  parent.ctx.model = { id: "new selection" };
  await poll();
  assert.equal(parent.calls.length, 6, "unavailable does not retry after a model is selected");
  let finish;
  parent.answer = () => new Promise((resolve) => { finish = resolve; });
  await handback(worker, "Soon superseded");
  await poll();
  await worker.command("clear");
  finish(useful);
  await poll();
  assert.deepEqual(parent.notices, []);
});

test("disable, archive, and reload cancel in-flight reviews without late display", async (t) => {
  const { db, parent, worker, poll, reloadParent } = fixture(t);
  await optIn(parent);
  let finish;
  parent.answer = () => new Promise((resolve) => { finish = resolve; });
  await handback(worker, "Disable mid-flight");
  await poll();
  await parent.command("notifications off");
  assert.equal(parent.calls[0][2].signal.aborted, true);
  finish(useful);
  await poll();
  assert.deepEqual(parent.notices, ["Project completion reviews disabled."]);

  await optIn(parent);
  await handback(worker, "In flight at reload");
  await poll();
  await handback(worker, "Unclaimed at reload");
  parent.close("reload");
  assert.equal(parent.calls[1][2].signal.aborted, true);
  finish(useful);
  const replacement = reloadParent();
  await poll();
  assert.deepEqual(parent.notices, []);
  assert.equal(replacement.calls.length, 1, "only the unclaimed completion survives reload");
  assert.match(replacement.calls[0][1].messages[0].content[0].text, /Unclaimed at reload/);
  assert.equal(replacement.notices.length, 1);

  replacement.answer = parent.answer;
  await handback(worker, "In flight at archive");
  await poll();
  worker.close();
  replacement.ctx.shutdown = () => {}; // Observe the archive gate before session_shutdown.
  await replacement.command("close");
  assert.equal(replacement.calls[1][2].signal.aborted, true);
  finish(useful);
  await poll();
  assert.equal(typeof db.project("release").archivedAt, "number");
  assert.equal(replacement.notices.length, 2, "one prior hint and the user-requested archive receipt");
});

test("the new automated worker quits after a committed handback without losing the parent's idle review", async (t) => {
  const { db, parent, worker: interactive, delegate, tickQuit, poll } = fixture(t);
  await optIn(parent);
  const worker = delegate("one-shot");
  assert.deepEqual(worker.prompts, ["Original brief"]);
  worker.start();
  worker.emit("tool_execution_end", { toolName: "read", isError: true });
  await worker.report("Recovered: checks passed.");
  worker.settle();
  assert.equal(worker.quits, 0, "not during settled handlers");
  tickQuit();
  assert.equal(worker.quits, 1);
  assert.equal(db.get(worker.id).attached, false);
  assert.equal(db.get(worker.id).reportNote, "Recovered: checks passed.");
  await poll(); await poll();
  assert.equal(parent.calls.length, 1);
  assert.deepEqual(parent.branch, []);
  const reopened = worker.reopen();
  await handback(reopened, "Manual turns stay open.", "done");
  await handback(interactive, "Existing worker stays open.");
  tickQuit();
  assert.ok(db.get(worker.id).attached && db.get("parent").attached);
});

test("autoquit is limited to a valid final handback, and yields to queued or direct work", async (t) => {
  const { db, delegate, tickQuit } = fixture(t);
  const cases = {
    "No report": async (w) => w.settle(),
    "Cleared report": async (w) => { await w.report("Preliminary"); await w.report(undefined, "clear"); w.settle(); },
    "Aborted": async (w) => { await w.report("Preliminary"); w.settle("aborted", true); },
    "Error settlement": async (w) => { await w.report("Preliminary"); w.settle("error"); },
    "Late tool error": async (w) => { await w.report("Preliminary"); w.emit("tool_execution_end", { toolName: "read", isError: true }); w.settle(); },
    "Second low-level run": async (w) => { await w.report("Preliminary"); w.emit("agent_start"); w.settle(); },
    "Queued input": async (w) => { await w.report("Preliminary"); w.settle(); w.queued = true; },
    "Pending manual key": async (w) => { await w.report("Preliminary"); w.settle(); w.terminal(); },
    "Draft in editor": async (w) => { await w.report("Preliminary"); w.settle(); w.editor = "human draft"; },
    "Board opened chat": async (w) => { await w.report("Preliminary"); w.settle(); db.manualChat(w.id); },
    "Replaced report": async (w) => { await w.report("Preliminary"); w.settle(); await w.command("needs New question"); },
    "No committed result": async (w) => { await w.report("Preliminary", "ready", false); w.settle(); },
  };
  for (const [name, run] of Object.entries(cases)) {
    const worker = delegate(name);
    worker.start();
    await run(worker);
    tickQuit();
    assert.equal(worker.quits, 0, name);
    assert.equal(db.get(worker.id).attached, true, name);
    worker.close();
  }
  const question = delegate("question");
  await handback(question, "Which environment?", "needs-you");
  tickQuit();
  assert.equal(question.quits, 1);
  assert.equal(db.get(question.id).reportState, "needs-you");
});

test("a reviewer that ignores cancellation is bounded and cannot display later", async () => {
  let finish, notice, signal;
  const runner = createCompletionReview({ busy: () => false, timeoutMs: 5, current: () => true,
    claim: () => ({ receipt: "test", title: "Worker", note: "result", taskOutcome: null, kind: "done" }) });
  const ctx = { mode: "tui", hasUI: true, isIdle: () => true, hasPendingMessages: () => false, model: {},
    ui: { notify: (text) => { notice = text; } }, modelRegistry: { hasConfiguredAuth: () => true,
      complete: (_model, _context, options) => { signal = options.signal; return new Promise((resolve) => { finish = resolve; }); } } };
  // Keep the test process alive while awaiting the review's unref'd deadline.
  const keepAlive = setTimeout(() => {}, 1000);
  try { await runner.poll(ctx); }
  finally { clearTimeout(keepAlive); }
  assert.equal(signal.aborted, true);
  finish(useful);
  await flush();
  assert.equal(notice, undefined);
});
