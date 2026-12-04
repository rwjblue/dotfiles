import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { openChat, parkChat } from "./rex.mjs";

const chat = { id: "abc", title: "-a; echo hello", cwd: "/with spaces", mode: "read-only", attached: false };
const env = { anchor: "block:origin", extension: "/pi/projects.ts", node: "/node", cli: "/pi", agentDir: "/agent" };

test("authenticated Rex route carries a session id and arguments, not a brief or an injected shell command", async () => {
  const calls = [];
  const exec = async (args) => {
    calls.push(args);
    if (args.includes("whoami")) return { endpoint: "unix:///rex.sock" };
    if (args.includes("window") && args.includes("new")) return { block_ids: ["block:created"] };
    return { session_id: "session:x" };
  };
  let polls = 0;
  const get = () => ++polls > 1 ? { ...chat, attached: true, block: "block:created" } : chat;
  await openChat({ ...env, exec, chat, fresh: true, begin: () => true, get, wait: async () => {}, launch: "ticket", focus: false });
  const spawn = calls[2];
  assert.deepEqual(calls[1], ["block", "inspect", "-s", "block:origin", "--json", "--", "block:origin"]);
  assert.ok(spawn.includes("--focus=false"));
  assert.ok(spawn.includes("--shell=none"));
  assert.ok(spawn.includes("--no-mcp"));
  assert.ok(spawn.includes("--no-approve"));
  assert.deepEqual(spawn.slice(-5), ["--name", "-a; echo hello", "--session-id", "abc", "--offline"]);
  assert.equal(polls, 2, "the pane alone is not confirmation");
});

test("a project coordinator is opened by its saved path, never as a blank replacement", async (t) => {
  const calls = [];
  const block = "block:coordinator";
  const exec = async (args) => {
    calls.push(args);
    if (args.includes("whoami")) return { endpoint: "unix:///rex.sock" };
    return { block_ids: [block] };
  };
  const coordinator = { ...chat, project: "release", parent: null, path: null, mode: "normal" };
  const launch = { ...env, exec, targetSession: "session:home", launch: "ticket", label: "Coordinator" };
  await assert.rejects(openChat({ ...launch, chat: coordinator, begin: () => assert.fail("No launch without a saved transcript") }), /no saved transcript/);
  const dir = mkdtempSync(join(tmpdir(), "project-rex-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "coordinator.jsonl");
  writeFileSync(path, "");
  await assert.rejects(openChat({ ...launch, chat: { ...coordinator, path },
    begin: () => assert.fail("No launch for an empty transcript") }), /does not match/);
  writeFileSync(path, JSON.stringify({ type: "session", id: coordinator.id }) + "\n");
  await openChat({ ...launch, chat: { ...coordinator, path }, begin: () => true, get: () => ({ attached: true, block }) });
  assert.deepEqual(calls.at(-1).slice(-2), ["--session", path]);
  assert.ok(!calls.at(-1).includes("--session-id"));
});

test("an existing attachment is focused even if in another Rex session; an unknown live block is not restarted", async () => {
  const calls = [];
  const exec = async (args) => {
    calls.push(args);
    if (args[0] === "session") return { label: "Other project" };
    return { session_id: args.at(-1) === "block:old" ? "session:other" : "session:x" };
  };
  const result = await openChat({ ...env, exec, chat: { ...chat, attached: true, block: "block:old" } });
  assert.deepEqual(calls[2], ["focus", "-s", "session:other", "--", "block:old"]);
  assert.match(result, /Other project.*Switch to that session/);
  await assert.rejects(openChat({ ...env, exec, chat: { ...chat, attached: true } }), /outside Rex/);
});

test("an ambiguous Rex call is reported and not retried", async () => {
  let attempts = 0;
  const exec = async (args) => {
    if (args.includes("whoami")) return { endpoint: "unix:///rex.sock" };
    if (args.includes("new")) { attempts++; throw new Error("timeout"); }
    return { session_id: "session:x" };
  };
  await assert.rejects(openChat({ ...env, exec, chat, fresh: true, begin: () => true, launch: "ticket" }), /Check Rex/);
  assert.equal(attempts, 1);
  await assert.rejects(openChat({ ...env, exec, chat, fresh: true, begin: () => false, launch: "ticket" }), /already/);
  assert.equal(attempts, 1);
});

test("creating a pane without a Pi registry claim is not a successful launch", async () => {
  let launches = 0;
  const exec = async (args) => {
    if (args.includes("whoami")) return { endpoint: "unix:///rex.sock" };
    if (args.includes("new")) { launches++; return { block_ids: ["block:created"] }; }
    return { session_id: "session:x" };
  };
  const open = { ...env, exec, chat, fresh: true, get: () => chat, wait: async () => {}, launch: "ticket" };
  await assert.rejects(openChat({ ...open, begin: () => true }), /Pi hasn't attached/);
  await assert.rejects(openChat({ ...open, begin: () => false }), /launch is already pending/);
  assert.equal(launches, 1);
});

test("park and reconnect move the same Rex pane instead of launching another Pi", async () => {
  let placement = "placed";
  const calls = [];
  const exec = async (args) => {
    calls.push(args);
    if (args.includes("session.detach_block")) placement = "detached";
    if (args.includes("session.move_block")) placement = "placed";
    return { session_id: "session:x", block: { placement: args.at(-1) === "block:worker" ? placement : "placed" } };
  };
  await parkChat({ exec, block: "block:worker", coordinator: "block:origin" });
  assert.equal(placement, "detached");
  await parkChat({ exec, block: "block:worker", coordinator: "block:origin" });
  assert.equal(calls.filter((args) => args.includes("session.detach_block")).length, 1);
  await openChat({ ...env, exec, chat: { ...chat, attached: true, block: "block:worker" } });
  assert.equal(placement, "placed");
  assert.ok(calls.some((args) => args.includes("session.move_block")));
  assert.ok(!calls.some((args) => args.includes("new")));
  assert.deepEqual(calls.at(-1), ["focus", "-s", "session:x", "--", "block:worker"]);
});
