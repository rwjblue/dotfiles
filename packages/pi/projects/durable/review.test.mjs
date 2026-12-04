import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { test } from "node:test";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxProvider, fauxAssistantMessage as say, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { openRegistry } from "../registry.mjs";
import { expect, workerRequest, workspace } from "../durable-protocol.mjs";
import { startHost } from "./host.mjs";

const model = { provider: "faux", modelId: "faux-1" };
const call = (name, args) => say(fauxToolCall(name, args), { stopReason: "toolUse" });
const write = (path, content) => call("write", { path, content });
const verdict = decision => say(JSON.stringify({ decision, reason: `Fixture says ${decision}.` }));
const brief = "Write the test fixtures inside the assigned checkout.";
const instructions = "Review only fixture writes needed by the mission.";

async function fixture(t, responses, mode = "reviewed", tools = ["write"]) {
  const cwd = realpathSync(mkdtempSync("/tmp/pd-review-"));
  const file = join(cwd, "state", "durable-board.sqlite");
  const owner = "owner", parent = randomUUID();
  let offset = 0;
  const now = () => Date.now() + offset;
  const store = openRegistry({ file, now });
  let host;
  t.after(async () => {
    await host?.close();
    store.close();
    rmSync(cwd, { recursive: true, force: true });
  });
  store.claim({ id: parent, owner, cwd, path: join(cwd, "coordinator.jsonl"), pid: process.pid, title: "Coordinator" });
  store.attach("test", parent, true);
  const task = store.work.saveTask(parent, owner, { title: "Review", outcome: "Fixture only" });
  const [{ id: worker }] = store.reserveWorkers({ parent, key: "dispatch", task: task.id, mode: "normal", model,
    thinkingLevel: "off", workspace: workspace(cwd),
    ...(mode ? { authorization: { mode, tools, ...(mode === "reviewed" ? { instructions } : {}) } } : {}) }, [{ title: "Worker", brief }], owner);
  const faux = fauxProvider();
  const models = createModels();
  models.setProvider(faux.provider);
  faux.setResponses(responses);
  const request = (op, data = {}) => workerRequest(file, { op, worker, ...data });
  const inspect = () => request("inspect");
  const board = () => store.get(worker);
  const start = async () => { host = await startHost(file, { models, now }); };
  const stopHost = async () => { await host?.close(); host = undefined; };
  await start();
  const dispatch = () => request("apply", { id: store.durable.binding(worker).dispatch });
  const detach = () => store.release(parent, owner);
  const manual = async (view, allow) => {
    const id = randomUUID();
    store.durable.save({ id, worker, kind: "decide", expected: expect(view), data: { allow } });
    return request("apply", { id });
  };
  const until = async check => {
    for (let i = 0; i < 250; i++) {
      const value = await check();
      if (value) return value;
      await delay(15);
    }
    assert.fail(JSON.stringify({ board: board(), view: await inspect(), calls: faux.state.callCount }));
  };
  return { cwd, board, inspect, start, stopHost, dispatch, detach, manual, until,
    advance: ms => { offset += ms; }, calls: () => faux.state.callCount };
}

test("only an exact permission wakes tool-free review; detached coordinator and ordinary handback need no turn", async t => {
  const first = Promise.withResolvers();
  let input, completion;
  const fx = await fixture(t, [() => first.promise, ctx => {
    input = ctx;
    return verdict("allow");
  }, ctx => {
    completion = ctx;
    return call("project_report", { state: "ready", note: "One checked scratch write." });
  }, say("Done")], "reviewed", ["bash"]);
  await fx.dispatch();
  fx.detach();
  first.resolve(call("bash", { command: "printf 'once\\n' >> effect.txt" }));
  const row = await fx.until(() => fx.board().state === "ready" && fx.board());
  assert.equal(row.decision.state, "allowed");
  assert.equal(row.decision.reason, "Fixture says allow.");
  assert.equal(readFileSync(join(fx.cwd, "effect.txt"), "utf8"), "once\n");
  assert.deepEqual(input.messages.flatMap(message => message.toolsAdded ?? []), []);
  assert.deepEqual(input.messages.map(message => message.role), ["system", "user"]);
  assert.match(JSON.stringify(input.messages[0]), /permission reviewer/);
  const presented = JSON.stringify(input.messages[1].content);
  for (const part of [brief, instructions, "effect.txt"]) assert.ok(presented.includes(part), presented);
  assert.doesNotMatch(JSON.stringify(completion), /permission reviewer|Fixture says allow/);
  assert.equal(existsSync(join(fx.cwd, "coordinator.jsonl")), false);
  assert.equal(fx.calls(), 4);
});

for (const scenario of ["deny", "escalate", "invalid"]) test(`${scenario} does not execute the parked action`, async t => {
  const fx = await fixture(t, [write("never.txt", "bad"), scenario === "invalid" ? say('{"decision":"allow","reason":"bad","extra":true}') : verdict(scenario), say("Done")]);
  await fx.dispatch();
  if (scenario === "deny") {
    await fx.until(async () => fx.board().decision?.state === "denied" && !(await fx.inspect()).run);
    assert.equal(fx.calls(), 3);
  } else {
    const row = await fx.until(() => fx.board().decision?.state === "escalated" && fx.board().state === "needs-you" && fx.board());
    assert.ok(row.reportId);
    assert.equal(fx.calls(), 2);
    assert.equal((await fx.inspect()).question.kind, "permission");
  }
  assert.equal(existsSync(join(fx.cwd, "never.txt")), false);
});

test("manual denial fences a competing background allow for the same question", async t => {
  const reviewing = Promise.withResolvers();
  const fx = await fixture(t, [write("never.txt", "bad"), () => reviewing.promise, say("Done")]);
  try {
    await fx.dispatch();
    await fx.until(() => fx.calls() === 2);
    const original = await fx.inspect();
    assert.equal((await fx.manual(original, false)).state, "applied");
    reviewing.resolve(verdict("allow"));
    await fx.until(() => fx.board().decision?.state === "escalated");
    assert.equal(existsSync(join(fx.cwd, "never.txt")), false);
    assert.equal(fx.calls(), 3);
  } finally { reviewing.resolve(verdict("escalate")); }
});

test("an expired permission cannot execute even when the reviewer returns allow", async t => {
  const reviewing = Promise.withResolvers();
  const fx = await fixture(t, [write("never.txt", "bad"), () => reviewing.promise, say("Done")]);
  try {
    await fx.dispatch();
    await fx.until(() => fx.calls() === 2);
    fx.advance(16 * 60_000);
    reviewing.resolve(verdict("allow"));
    await fx.until(() => fx.board().decision?.state === "escalated");
    assert.equal(existsSync(join(fx.cwd, "never.txt")), false);
  } finally { reviewing.resolve(verdict("escalate")); }
});

test("closing and reopening the host during review does not re-request or deliver a verdict", async t => {
  const reviewing = Promise.withResolvers();
  const fx = await fixture(t, [write("never.txt", "bad"), () => reviewing.promise]);
  try {
    await fx.dispatch();
    await fx.until(() => fx.calls() === 2);
    const original = await fx.inspect();
    await fx.stopHost();
    reviewing.resolve(verdict("allow"));
    await fx.start();
    const restored = await fx.inspect();
    assert.equal(restored.paused, true);
    assert.equal(restored.question.id, original.question.id);
    await fx.until(() => fx.board().state === "needs-you" && fx.board().decision?.state === "escalated");
    assert.equal(fx.calls(), 2);
    assert.equal(existsSync(join(fx.cwd, "never.txt")), false);
  } finally { reviewing.resolve(verdict("escalate")); }
});

test("full access executes only its granted tools without review; existing manual workers stay manual", async t => {
  let offered;
  const full = await fixture(t, [ctx => {
    offered = ctx.messages.flatMap(message => message.toolsAdded ?? []);
    return write("first.txt", "1");
  }, write("second.txt", "2"), say("Done")], "full");
  await full.dispatch();
  await full.until(async () => full.calls() === 3 && !(await full.inspect()).run);
  assert.deepEqual(offered.map(tool => tool.name).sort(), ["project_report", "read", "write"]);
  assert.equal(readFileSync(join(full.cwd, "first.txt"), "utf8"), "1");
  assert.equal(readFileSync(join(full.cwd, "second.txt"), "utf8"), "2");
  assert.equal(full.board().decision, undefined);

  const manual = await fixture(t, [write("never.txt", "3")], null);
  await manual.dispatch();
  await manual.until(() => manual.board().state === "needs-you");
  assert.equal(manual.calls(), 1);
  assert.equal(manual.board().decision, undefined);
  assert.equal(existsSync(join(manual.cwd, "never.txt")), false);
});
