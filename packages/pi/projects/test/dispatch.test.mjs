import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { registerCoordinator } from "../coordinator.ts";
import { openRegistry } from "../registry.mjs";
import { createServer } from "node:net";
import { once } from "node:events";
import { digest, socketPath } from "../durable-protocol.mjs";

const unixTest = (name, run) => test(name, { skip: process.platform === "win32" && "Durable host requires Unix sockets" }, run);
const briefs = [
  { title: "Implement", brief: "Change the rollout.\n  Verify the preview." },
  { title: "Document", brief: "Explain the rollout in the guide." },
  { title: "Test", brief: "Add coverage for the fallback." },
];

async function fixture(t) {
  const dir = realpathSync(mkdtempSync("/tmp/pi dispatch "));
  const block = process.env.REX_BLOCK;
  process.env.REX_BLOCK = "fixture-anchor";
  const store = openRegistry({ file: join(dir, "board.sqlite") });
  t.after(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
    if (block === undefined) delete process.env.REX_BLOCK;
    else process.env.REX_BLOCK = block;
  });
  const link = join(dir, "alias");
  symlinkSync(dir, link, "dir");
  const id = "coordinator", owner = "attachment", project = "rollout";
  store.claim({ id, owner, cwd: dir, path: join(dir, "session.jsonl"), title: "Coordinator", pid: process.pid });
  store.attach(project, id, true);
  const task = store.work.saveTask(id, owner, { title: "Roll out", outcome: "Verified preview" });
  const tools = new Map(), prompts = [], launched = [], submissions = [];
  const state = { approve: () => false, tools: ["read", "write", "bash"], reviewVersion: 1 };
  const childChats = () => store.list(project).filter((row) => row.parent === id);
  const host = createServer(sock => sock.on("data", chunk => {
    const { op, id } = JSON.parse(chunk);
    if (op === "ping") return sock.end(JSON.stringify({ ok: true, value: { permissionReview: state.reviewVersion } }) + "\n");
    const command = store.durable.intent(id).command;
    if (op === "receipt") return sock.end(JSON.stringify({ ok: true, value: store.durable.intent(id).receipt }) + "\n");
    assert.equal(op, "apply");
    assert.deepEqual(store.durable.admit(id).command, command);
    launched.push(command.worker);
    submissions.push(command);
    if (command.data.text === briefs[1].brief) return sock.destroy(); // not admitted
    const receipt = { id, hash: digest(command), state: "applied" };
    store.durable.record(id, receipt);
    if (command.data.text === briefs[2].brief) return sock.destroy(); // admitted, reply lost
    sock.end(JSON.stringify({ ok: true, value: receipt }) + "\n");
  }));
  host.listen(socketPath(store.file));
  await once(host, "listening");
  t.after(() => new Promise(resolve => host.close(resolve)));
  registerCoordinator({ registerTool: tool => tools.set(tool.name, tool), getThinkingLevel: () => "off", getActiveTools: () => state.tools }, {
    current: () => ({ store, id, owner }),
    approve: () => assert.fail("Dispatch does not use the handoff approval"),
    approveDispatch: async (_ctx, preview, signal) => { prompts.push(preview); return state.approve(preview, signal); },
  });
  const execute = async (tool, key, input, signal) => (await tools.get(tool).execute(key, { task: task.id, ...input }, signal, undefined,
    { mode: "tui", cwd: link, model: { provider: "fixture", id: "fake" } })).content[0].text;
  return { state, store, task, dir, link, childChats, prompts, launched, submissions,
    batch: (input = {}, key = "batch", signal) => execute("project_delegate_batch", key, { workers: structuredClone(briefs), ...input }, signal),
    single: (input, key = "single", signal) => execute("project_delegate", key, { ...briefs[0], ...input }, signal),
  };
}

unixTest("one exact approval for a writable batch; declined and aborted previews do not stage work", async (t) => {
  const fx = await fixture(t);
  assert.match(await fx.batch(), /cancelled/);
  assert.deepEqual(fx.childChats(), []);
  assert.deepEqual(fx.launched, []);
  const controller = new AbortController();
  fx.state.approve = () => { controller.abort(); return true; };
  assert.match(await fx.batch({}, "aborted", controller.signal), /cancelled/);
  assert.deepEqual(fx.childChats(), []);

  const input = structuredClone(briefs);
  fx.state.approve = (preview) => {
    assert.deepEqual(preview, { project: "rollout", task: fx.task.id, title: "Roll out", cwd: fx.dir, briefs });
    assert.deepEqual(fx.childChats(), [], "no brief is staged before approval");
    assert.ok(Object.isFrozen(preview.briefs) && preview.briefs.every(Object.isFrozen));
    input[0].brief = "An edit made while waiting for consent";
    return true;
  };
  const approved = JSON.parse(await fx.batch({ workers: input }));
  assert.equal(fx.prompts.length, 3, "just one prompt for each attempted batch");
  assert.deepEqual(approved.launches.map(({ title, status }) => [title, status]), [
    ["Implement", "confirmed"], ["Document", "unconfirmed"], ["Test", "unconfirmed"],
  ]);
  const [confirmed, undelivered, noAck] = approved.launches.map(({ worker }) => worker);
  assert.equal(fx.store.durable.intent(fx.store.durable.binding(confirmed).dispatch).command.data.text, briefs[0].brief);
  assert.equal(fx.store.work.task(fx.task.id, "rollout").status, "planned", "do not invalidate remaining approvals");
  const repeated = JSON.parse(await fx.batch());
  assert.deepEqual(repeated.launches.map(({ worker }) => worker), [confirmed, undelivered, noAck]);
  assert.deepEqual(repeated.launches.map(({ status }) => status), ["confirmed", "unconfirmed", "confirmed"]);
  await assert.rejects(fx.batch({ workers: input }), /different brief/);
  assert.equal(fx.prompts.length, 3);
  assert.equal(fx.submissions.length, 3);
  assert.equal(fx.launched.length, 3);
});

unixTest("read-only dispatch is prompt-free; a single writable worker uses the same approval", async (t) => {
  const fx = await fixture(t);
  const readonly = JSON.parse(await fx.single({})).launches[0];
  assert.equal(readonly.status, "confirmed");
  assert.equal(fx.store.get(readonly.worker).mode, "read-only");
  assert.equal(fx.prompts.length, 0);
  assert.match(await fx.single({ access: "write" }, "write"), /cancelled/);
  assert.deepEqual(fx.prompts[0].briefs, [briefs[0]]);
  fx.state.approve = () => true;
  const writable = JSON.parse(await fx.single({ access: "write" }, "write")).launches[0];
  assert.equal(writable.status, "confirmed");
  assert.equal(fx.store.get(writable.worker).mode, "normal");
  assert.equal(fx.prompts.length, 2);
});

unixTest("reviewed and full modes bind an exact grant and fail closed without a known ceiling or compatible host", async t => {
  const fx = await fixture(t);
  fx.state.tools = ["read"];
  await assert.rejects(fx.single({ access: "full" }), /No writable tools/);
  fx.state.tools = ["read", "write", "mcp__files"];
  fx.state.reviewVersion = 0;
  await assert.rejects(fx.single({ access: "reviewed" }), /does not support/);
  assert.deepEqual(fx.prompts, []);
  fx.state.reviewVersion = 1;
  assert.match(await fx.single({ access: "full" }), /cancelled/);
  assert.deepEqual(fx.childChats(), []);
  assert.deepEqual(fx.prompts[0].authorization, { mode: "full", tools: ["write"] });
  fx.state.approve = () => { fx.state.tools = ["read", "edit"]; return true; };
  await assert.rejects(fx.single({ access: "reviewed" }), /tools changed/);
  assert.deepEqual(fx.childChats(), []);
  fx.state.approve = () => true;
  const reviewed = { access: "reviewed", reviewInstructions: "Write only the approved fixtures." };
  const { worker } = JSON.parse(await fx.single(reviewed)).launches[0];
  assert.deepEqual(fx.store.durable.binding(worker).scope.authorization,
    { mode: "reviewed", tools: ["edit"], instructions: reviewed.reviewInstructions });
  await assert.rejects(fx.single({ ...reviewed, reviewInstructions: "Allow a broader scope" }), /different brief/);
  assert.equal(fx.launched.length, 1);
});

unixTest("approval does not follow a checkout alias that changes while the prompt is open", async (t) => {
  const fx = await fixture(t);
  fx.state.approve = () => {
    const other = join(fx.dir, "other");
    mkdirSync(other);
    rmSync(fx.link);
    symlinkSync(other, fx.link, "dir");
    return true;
  };
  await assert.rejects(fx.batch(), /checkout changed/);
  assert.deepEqual(fx.childChats(), []);
  assert.deepEqual(fx.launched, []);
});

unixTest("invalid scope, invalid members and exhausted capacity fail before approval or reservation", async (t) => {
  const fx = await fixture(t);
  await assert.rejects(fx.batch({ task: "missing" }), /task/i);
  const file = join(fx.dir, "not-a-directory");
  writeFileSync(file, "");
  await assert.rejects(fx.batch({ cwd: file }), /directory/);
  await assert.rejects(fx.batch({ workers: [] }), /Choose 1/);
  await assert.rejects(fx.batch({ workers: Array(5).fill(briefs[0]) }), /Choose 1/);
  await assert.rejects(fx.batch({ workers: [briefs[0], { ...briefs[1], brief: " " }] }), /non-empty/);
  await assert.rejects(fx.batch({ workers: [briefs[0], { ...briefs[1], title: "\n " }] }), /Name each/);
  await assert.rejects(fx.batch({ workers: [briefs[0], briefs[0]] }), /distinct/);
  assert.deepEqual(fx.childChats(), []);
  assert.equal(fx.prompts.length, 0);

  // Put the task in flight so an intervening dispatch takes capacity but does not revise it.
  fx.store.work.saveTask("coordinator", "attachment", { id: fx.task.id, status: "in-flight" });
  fx.state.approve = async () => {
    await fx.single({}, "first"); await fx.single({}, "second");
    return true;
  };
  await assert.rejects(fx.batch(), /exceed 4/);
  assert.equal(fx.childChats().length, 2, "no partial staging of the approved batch");
  assert.equal(fx.prompts.length, 1);
  await assert.rejects(fx.batch(), /exceed 4/);
  assert.equal(fx.prompts.length, 1, "reject at capacity before showing another prompt");
});
