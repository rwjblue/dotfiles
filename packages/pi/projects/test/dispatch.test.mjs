import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { registerCoordinator } from "../coordinator.ts";
import { openRegistry } from "../registry.mjs";
import { openChat } from "../rex.mjs";

const directoryLink = process.platform === "win32" ? "junction" : "dir";
const briefs = [
  { title: "Implement", brief: "Change the rollout.\n  Verify the preview." },
  { title: "Document", brief: "Explain the rollout in the guide." },
  { title: "Test", brief: "Add coverage for the fallback." },
];

function fixture(t) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "pi dispatch ")));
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
  symlinkSync(dir, link, directoryLink);
  const id = "coordinator", owner = "attachment", project = "rollout";
  store.claim({ id, owner, cwd: dir, path: join(dir, "session.jsonl"), title: "Coordinator", pid: process.pid });
  store.attach(project, id, true);
  const task = store.work.saveTask(id, owner, { title: "Roll out", outcome: "Verified preview" });
  const tools = new Map(), prompts = [], launched = [], submissions = [];
  const state = { approve: () => false };
  const childChats = () => store.list(project).filter((row) => row.parent === id);
  registerCoordinator({ registerTool: (tool) => tools.set(tool.name, tool) }, {
    current: () => ({ store, id, owner }),
    approve: () => assert.fail("Dispatch does not use the handoff approval"),
    approveDispatch: async (_ctx, preview, signal) => { prompts.push(preview); return state.approve(preview, signal); },
    launch: (worker) => {
      launched.push(worker);
      return openChat({ chat: worker, extension: "/fixture/projects.ts", node: "/node", cli: "/pi", agentDir: "/fixture",
        begin: store.beginOpen, get: store.get, launch: `ticket-${worker.id}`, wait: async () => {},
        targetSession: "fixture-session", hidden: true, fresh: true,
        exec: async (args) => {
          if (args[0] === "whoami") {
            if (worker.title === "Document") throw new Error("Rex unavailable before submission");
            return { endpoint: "unix:///fixture" };
          }
          assert.equal(args.at(-2), "session.new_block");
          const launch = JSON.parse(args.at(-1));
          submissions.push(launch);
          assert.equal(launch.options.env.PI_PROJECTS_LAUNCH, `${worker.id}:${launch.idempotency_key}`);
          assert.ok(!briefs.some(({ brief }) => JSON.stringify(launch).includes(JSON.stringify(brief).slice(1, -1))), "no raw brief in Rex parameters");
          assert.deepEqual(launch.options.command.slice(-4 - (worker.mode === "read-only" ? 1 : 0), worker.mode === "read-only" ? -1 : undefined),
            ["--name", worker.title, "--session-id", worker.id]);
          if (worker.title === "Test") throw new Error("Request timed out after submission");
          assert.equal(store.brief(worker.id, "worker-attachment"), null, "no brief before claim");
          assert.equal(store.claim({ ...worker, owner: "worker-attachment", pid: process.pid,
            block: "fixture-worker", path: join(dir, "worker.jsonl"), launch: launch.idempotency_key }), true);
          store.activity(worker.id, "worker-attachment", "working");
          return { block_id: "fixture-worker" };
        },
      });
    },
  });
  const execute = async (tool, key, input, signal) => (await tools.get(tool).execute(key, { task: task.id, ...input }, signal, undefined,
    { mode: "tui", cwd: link })).content[0].text;
  return { state, store, task, dir, link, childChats, prompts, launched, submissions,
    batch: (input = {}, key = "batch", signal) => execute("project_delegate_batch", key, { workers: structuredClone(briefs), ...input }, signal),
    single: (input, key = "single", signal) => execute("project_delegate", key, { ...briefs[0], ...input }, signal),
  };
}

test("one exact approval for a writable batch; declined and aborted previews do not stage work", async (t) => {
  const fx = fixture(t);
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
    ["Implement", "confirmed"], ["Document", "failed"], ["Test", "unconfirmed"],
  ]);
  const [confirmed, failed, unconfirmed] = approved.launches.map(({ worker }) => worker);
  assert.equal(fx.store.brief(confirmed, "worker-attachment"), briefs[0].brief);
  assert.equal(fx.store.get(failed).state, "interrupted");
  assert.equal(fx.store.beginOpen(unconfirmed, "second ticket"), false, "keep the ambiguous launch ticket");
  assert.equal(fx.store.work.task(fx.task.id, "rollout").status, "in-flight");
  const repeated = JSON.parse(await fx.batch());
  assert.deepEqual(repeated.launches.map(({ worker }) => worker), [confirmed, failed, unconfirmed]);
  assert.ok(repeated.launches.every(({ launch }) => /No launch repeated/.test(launch)));
  await assert.rejects(fx.batch({ workers: input }), /different brief/);
  assert.equal(fx.prompts.length, 3);
  assert.equal(fx.submissions.length, 2);
  assert.equal(fx.launched.length, 3);
});

test("read-only dispatch is prompt-free; a single writable worker uses the same approval", async (t) => {
  const fx = fixture(t);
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

test("approval does not follow a checkout alias that changes while the prompt is open", async (t) => {
  const fx = fixture(t);
  fx.state.approve = () => {
    const other = join(fx.dir, "other");
    mkdirSync(other);
    rmSync(fx.link);
    symlinkSync(other, fx.link, directoryLink);
    return true;
  };
  await assert.rejects(fx.batch(), /checkout changed/);
  assert.deepEqual(fx.childChats(), []);
  assert.deepEqual(fx.launched, []);
});

test("invalid scope, invalid members and exhausted capacity fail before approval or reservation", async (t) => {
  const fx = fixture(t);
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

  // Another dispatch takes a slot while the compact prompt is open.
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
