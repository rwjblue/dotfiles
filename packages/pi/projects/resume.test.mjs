import assert from "node:assert/strict";
import { test } from "node:test";
import { resumePath } from "./resume.mjs";

const saved = { path: "/work/session.jsonl", attached: false, mode: null };
const opts = { chat: saved, idle: true, exists: () => true };

test("outside Rex, select the saved transcript for the current terminal", () => {
  assert.equal(resumePath(opts), saved.path);
});

test("don't interrupt work or bypass a worker's tool restrictions via a session switch", () => {
  assert.throws(() => resumePath({ ...opts, idle: false }), /current turn/);
  assert.throws(() => resumePath({ ...opts, chat: { ...saved, attached: true } }), /already open/);
  assert.throws(() => resumePath({ ...opts, chat: { ...saved, mode: "read-only" } }), /from Rex/);
  assert.throws(() => resumePath({ ...opts, exists: () => false }), /no saved transcript/);
});
