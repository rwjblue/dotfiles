import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import test from "node:test";
import rexTitles from "./agent/extensions/rex-task-title.ts";

// The Pi loader normally supplies these modules. The tests drive the extension
// with a fake Pi session/model registry and don't need the Pi application.
const stubs = new Map([
  ["@earendil-works/pi-ai", 'export const clampThinkingLevel = () => "minimal";'],
  ["typebox", "export const Type = { Object: (value) => value, Optional: (value) => value, String: (value) => value };"],
]);
const hooks = registerHooks({ resolve(specifier, context, next) {
  const stub = stubs.get(specifier);
  return next(stub ? `data:text/javascript,${encodeURIComponent(stub)}` : specifier, context);
} });
const { default: sessionTitles } = await import("./agent/extensions/session-title.ts");
hooks.deregister();

const user = (content) => ({ type: "message", message: { role: "user", content } });
const assistant = (text, extra = []) => ({ type: "message", message: {
  role: "assistant", content: [{ type: "text", text }, ...extra], stopReason: "stop",
} });
const modelResponse = (text) => ({ stopReason: "stop", content: [{ type: "text", text }] });
const flush = () => new Promise((resolve) => setImmediate(resolve));

function chat({ name, branch = [], saved = true, provider = "openai", oauth = false } = {}) {
  const events = new Map();
  const commands = new Map();
  const tools = new Map();
  const calls = [];
  const notices = [];
  const emit = (event, data) => events.get(event)?.(data, ctx);
  const ctx = {
    mode: "tui", hasUI: true,
    model: { provider, id: "main-model" },
    sessionManager: { getBranch: () => branch, getSessionFile: () => saved ? "chat.jsonl" : undefined },
    modelRegistry: {
      find: (provider, id) => ({ provider, id }),
      hasConfiguredAuth: () => true,
      isUsingOAuth: () => oauth,
      streamSimple(model, context, options) {
        const { promise, resolve } = Promise.withResolvers();
        calls.push({ model, context, options, resolve });
        return { result: () => promise };
      },
    },
    ui: { notify: (...args) => notices.push(args) },
  };
  const pi = {
    on: (event, cb) => events.set(event, cb),
    registerCommand: (command, def) => commands.set(command, def),
    registerTool: (tool) => tools.set(tool.name, tool),
    getSessionName: () => name,
    setSessionName(value) { name = value; emit("session_info_changed", { name }); },
    appendUsage() {},
  };
  sessionTitles(pi);
  return { pi, ctx, calls, notices, emit, retitle: (focus = "") => commands.get("retitle").handler(focus, ctx),
    rename: (params, signal) => tools.get("rename_chat").execute("id", params, signal, undefined, ctx) };
}

test("initial naming uses the first completed exchange without blocking or overwriting", async () => {
  const c = chat({ branch: [user("First topic"), assistant("Answer"), user("Later topic"), assistant("Another answer")] });
  c.emit("agent_settled", { aborted: true });
  assert.equal(c.calls.length, 0);
  c.emit("agent_settled", {});
  c.emit("agent_settled", {});
  assert.equal(c.calls.length, 1);
  assert.equal(c.calls[0].model.id, "gpt-5.4-nano");
  assert.deepEqual(JSON.parse(c.calls[0].context.messages[0].content).conversation, [
    { role: "user", text: "First topic" }, { role: "assistant", text: "Answer" },
  ]);
  c.calls[0].resolve(modelResponse('“First topic notes”'));
  await flush();
  assert.equal(c.pi.getSessionName(), "First topic notes");
  c.emit("agent_settled", {});
  assert.equal(c.calls.length, 1);
});

test("retitle on a non-Rex chat prefers recent text and stays on the active provider", async () => {
  const branch = [user("Old topic"), ...Array.from({ length: 6 }, (_, i) => user(`New topic ${i} ${"a".repeat(800)}`)),
    assistant("Recent answer", [{ type: "thinking", thinking: "private" }]),
    { type: "message", message: { role: "toolResult", content: [{ type: "text", text: "tool log" }] } }];
  const c = chat({ name: "Old title", branch, provider: "anthropic", saved: false });
  c.emit("agent_settled", {});
  assert.equal(c.calls.length, 0);
  const done = c.retitle("release checklist");
  assert.equal(c.calls[0].model.provider, "anthropic");
  assert.equal(c.calls[0].model.id, "main-model");
  const input = JSON.parse(c.calls[0].context.messages[0].content);
  assert.equal(input.focus, "release checklist");
  assert.equal(input.conversation.length, 6);
  assert.ok(input.conversation.every(({ text }) => text.length <= 650));
  assert.doesNotMatch(JSON.stringify(input), /Old topic|private|tool log/);
  c.calls[0].resolve(modelResponse("Release Checklist"));
  await done;
  assert.equal(c.pi.getSessionName(), "Release Checklist");
});

test("OpenAI OAuth keeps the active model rather than selecting an API-only model", async () => {
  const c = chat({ branch: [user("Current topic")], oauth: true });
  const done = c.retitle();
  assert.equal(c.calls[0].model.id, "main-model");
  c.calls[0].resolve(modelResponse("Current topic"));
  await done;
});

test("a plain-English rename can infer or use the supplied title literally", async () => {
  const c = chat({ branch: [user("Release checklist"), assistant("Here are the release gates."), user("Rename this chat")] });
  const inferred = c.rename({});
  assert.doesNotMatch(c.calls[0].context.messages[0].content, /Rename this chat/);
  c.calls[0].resolve(modelResponse("Release gates"));
  assert.equal((await inferred).details.name, "Release gates");
  assert.equal((await c.rename({ title: 'Release: "Go or no-go"' })).details.name, 'Release: "Go or no-go"');
  assert.equal(c.calls.length, 1);
  await assert.rejects(c.rename({ title: " \n " }), /cannot be blank/);
});

test("discard a title if /name wins or the session is replaced", async () => {
  for (const event of ["manual name", "session_shutdown"]) {
    const c = chat({ name: "Original", branch: [user("Retitle topic")] });
    const done = c.retitle();
    if (event === "manual name") c.pi.setSessionName("Manual title");
    else c.emit(event, { reason: "new" });
    assert.ok(c.calls[0].options.signal.aborted);
    c.calls[0].resolve(modelResponse("Stale title"));
    await done;
    assert.equal(c.pi.getSessionName(), event === "manual name" ? "Manual title" : "Original");
  }
});

test("empty context or a failed naming request leaves the existing title alone", async () => {
  const empty = chat({ name: "Original" });
  await empty.retitle();
  assert.equal(empty.calls.length, 0);
  const c = chat({ name: "Original", branch: [user("Current topic")] });
  const done = c.retitle();
  c.calls[0].resolve({ stopReason: "error", content: [] });
  await done;
  assert.equal(c.pi.getSessionName(), "Original");
  assert.equal(c.notices[0][1], "warning");
});

test("Rex uses the Pi pane's containing tab in any session, or skips an unavailable pane", async (t) => {
  const original = process.env.REX_BLOCK;
  t.after(() => { if (original === undefined) delete process.env.REX_BLOCK; else process.env.REX_BLOCK = original; });
  const events = new Map();
  const calls = [];
  let found = true;
  const pi = {
    on: (event, cb) => events.set(event, cb),
    async exec(_command, args) {
      calls.push(args);
      return { code: found ? 0 : 1, stdout: JSON.stringify({
        session_id: "session:other", block: { block_id: "block:pi", window_id: "window:containing" },
      }) };
    },
  };
  delete process.env.REX_BLOCK;
  rexTitles(pi);
  assert.equal(events.size, 0);

  process.env.REX_BLOCK = "block:pi";
  rexTitles(pi);
  events.get("session_info_changed")({ name: "New title" }, { mode: "tui" });
  await flush();
  assert.deepEqual(calls, [
    ["--autostart=false", "block", "inspect", "--session", "block:pi", "--json", "--", "block:pi"],
    ["--autostart=false", "window", "rename", "--session", "session:other", "--", "window:containing", "New title"],
  ]);
  found = false;
  events.get("session_info_changed")({ name: "Pi only" }, { mode: "tui" });
  await flush();
  assert.equal(calls.filter((args) => args.includes("rename")).length, 1);
});
