import assert from "node:assert/strict";
import { once } from "node:events";
import { createConnection } from "node:net";
import { createInterface } from "node:readline";
import { stat } from "node:fs/promises";
import { dirname } from "node:path";
import test from "node:test";
import { conversationSnapshot, displayText } from "./context.mjs";
import { openRexChat } from "./rex.mjs";

const message = (role, content, stopReason) => ({ type: "message", message: { role, content, stopReason } });
test("side context keeps the summary and visible messages, not tools or unfinished content", () => {
  const snapshot = conversationSnapshot([
    { type: "compaction", summary: "Earlier decision" },
    message("user", "The original request"),
    message("assistant", [{ type: "thinking", thinking: "private" }, { type: "text", text: "Visible answer" }]),
    message("toolResult", [{ type: "text", text: "tool output" }]),
    message("assistant", [{ type: "text", text: "unfinished" }], "aborted"),
    { type: "custom_message", content: "hidden" },
  ]);
  assert.deepEqual(snapshot, {
    summary: "Earlier decision",
    recent: [{ role: "user", text: "The original request" }, { role: "assistant", text: "Visible answer" }],
  });
});

test("context stays bounded, favoring recent messages", () => {
  const recent = conversationSnapshot(Array.from({ length: 20 }, (_, n) => message("user", n + ": " + "a".repeat(2400)))).recent;
  assert.match(recent.at(-1).text, /^19: .*…$/);
  assert.ok(recent.reduce((total, entry) => total + entry.text.length, 0) <= 10_000);
  assert.ok(recent.length < 20);
  assert.ok(recent.every((entry) => entry.text.length <= 1800));
});

test("display filters terminal control bytes while keeping paragraphs", () => {
  assert.equal(displayText("Text\x1b]52;clipboard\x07\n\tOther\x00\x9b"), "Text]52;clipboard\n    Other");
});

function rexFixture(abortDuringLaunch = false) {
  const calls = [];
  const controller = new AbortController();
  let socket, lines;
  let discarded = false;
  const exec = async (args) => {
    calls.push(args);
    let reply;
    if (args.includes("inspect")) reply = { session_id: "session:origin", block: { window_id: "window:origin" } };
    else if (args.includes("session.new_layer")) {
      const payload = JSON.parse(args.at(-1));
      const socketPath = payload.layout.block.options.command.at(-1);
      assert.equal((await stat(dirname(socketPath))).mode & 0o777, 0o700);
      assert.equal(payload.window_id, "window:origin");
      assert.equal(payload.focus, true);
      assert.equal(payload.layout.block.options.shell, "none");
      assert.doesNotMatch(JSON.stringify(payload), /private question/);
      if (abortDuringLaunch) controller.abort();
      else {
        socket = createConnection(socketPath);
        lines = createInterface({ input: socket, crlfDelay: Infinity })[Symbol.asyncIterator]();
        await once(socket, "connect");
      }
      reply = { layer_id: "layer:side", block_ids: ["block:side"] };
    } else if (args.includes("focus")) {
      assert.deepEqual(args.slice(-4), ["-s", "block:side", "--", "block:side"]);
    } else if (args.includes("close")) {
      assert.deepEqual(args.slice(-5), ["close", "-s", "block:side", "--", "block:side"]);
    } else throw new Error("Unexpected command");
    return { code: 0, stdout: JSON.stringify(reply ?? {}) };
  };
  return {
    calls,
    controller,
    options: {
      exec, blockId: "block:origin", cwd: "/tmp", signal: controller.signal,
      prepare: (path) => ({ argv: ["pi", "--btw-socket", path], discard: () => { discarded = true; } }),
    },
    async message() { return JSON.parse((await lines.next()).value); },
    get socket() { return socket; },
    get discarded() { return discarded; },
  };
}

const rexTestOptions = { skip: process.platform === "win32", timeout: 2000 };

test("Rex starts in the originating float and refocuses by block ID with a draft", rexTestOptions, async (t) => {
  const rex = rexFixture();
  const question = "private question; /quit";
  const chat = await openRexChat({ ...rex.options, question });
  assert.ok(chat);
  t.after(() => chat.dispose());
  assert.deepEqual(await rex.message(), { kind: "prompt", text: question });
  assert.equal(await chat.focus("another private question"), "focused");
  assert.deepEqual(await rex.message(), { kind: "draft", text: "another private question" });
  assert.equal(rex.calls.filter((args) => args.includes("session.new_layer")).length, 1);
  assert.doesNotMatch(JSON.stringify(rex.calls), /private question/);

  rex.controller.abort();
  assert.equal(await chat.focus(""), "gone");
  assert.ok(!rex.discarded);
  assert.ok(!rex.calls.some((args) => args.includes("close")), "parent shutdown preserves the live child");
});

test("bare launch sends no prompt and a child quit drops its bridge", rexTestOptions, async (t) => {
  const rex = rexFixture();
  const chat = await openRexChat({ ...rex.options, question: "" });
  assert.ok(chat);
  t.after(() => chat.dispose());
  assert.equal(await chat.focus("only a draft"), "focused");
  assert.deepEqual(await rex.message(), { kind: "draft", text: "only a draft" });
  const closed = once(rex.socket, "close");
  rex.socket.end("q");
  await closed;
  assert.equal(await chat.focus(""), "gone");
  assert.ok(!rex.controller.signal.aborted);
});

test("abort during startup cleans up the pane and unused fork", rexTestOptions, async () => {
  const rex = rexFixture(true);
  assert.equal(await openRexChat({ ...rex.options, question: "" }), undefined);
  assert.ok(rex.discarded);
  assert.equal(rex.calls.filter((args) => args.includes("close")).length, 1);
});

test("unavailable Rex leaves safe fallback to the caller", async () => {
  const ctl = new AbortController();
  let calls = 0;
  const exec = async () => { calls++; return { code: 1, stdout: "" }; };
  const options = { cwd: "/tmp", signal: ctl.signal, exec, question: "", prepare: () => assert.fail() };
  assert.equal(await openRexChat(options), undefined);
  if (process.platform !== "win32") {
    assert.equal(await openRexChat({ ...options, blockId: "block:origin" }), undefined);
    assert.equal(calls, 1);
  }
  ctl.abort();
  assert.equal(await openRexChat({ ...options, blockId: "block:origin" }), undefined);
});
