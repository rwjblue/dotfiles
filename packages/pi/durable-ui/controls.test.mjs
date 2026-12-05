import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage as say, fauxProvider, fauxText, fauxThinking, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { initTheme } from "@earendil-works/pi-coding-agent";
import { CompactionEntry, createRegistry, defineExtension, defineTool, Harness, LiveDoc } from "@earendil-works/pi-durable";
import { obj } from "@earendil-works/pi-schema";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { createCommands, nextScopedModel, parseCommand } from "./commands.mjs";
import { fixtureControls } from "./self-test-controls.mjs";
import { createTranscript } from "./transcript.mjs";

const first = { provider: "faux", id: "base" };
const reasoning = { provider: "faux", id: "reasoning" };
const other = { provider: "other", id: "base" };
const select = target => ({ type: "model", ...target });
const think = thinkingLevel => ({ type: "thinking", thinkingLevel });

test("commands are opt-in, with one capability-filtered registry for completion and dispatch", async () => {
  let completion, controls, status, applied, detached;
  const commands = createCommands({ cwd: "/remote", editor: {
    setAutocompleteProvider: value => { completion = value; }, getExpandedText: () => "  pasted draft\nline two  ",
  }, keys: { matches: (key, binding) => key === binding },
    controls: () => controls, status: value => { status = value; }, lastAnswer: () => "",
    quit: () => { detached = true; }, apply: (_controls, action) => { applied = action; },
  });
  assert.equal(commands.submit("/model"), false);
  assert.equal(completion.getSuggestions(["/mo"], 0, 3, {}), null);
  controls = { model: first, models: [first, reasoning, other], cycleModels: [first, other, reasoning], thinkingLevels: ["off"] };
  assert.deepEqual((await completion.getSuggestions(["/mo"], 0, 3, {})).items.map(item => item.value), ["model"]);
  assert.equal(await completion.getSuggestions(["/com"], 0, 4, {}), null);
  assert.equal(completion.getSuggestions(["@secret"], 0, 7, {}), null);
  assert.equal(commands.submit("/model faux/reasoning"), true);
  assert.deepEqual(applied, select(reasoning));
  for (const text of ["/fork", "/compact"]) {
    assert.equal(commands.submit(text), true);
    assert.match(status, /not available/);
  }
  assert.equal(commands.submit("/copy"), true);
  assert.match(status, /No completed/);
  assert.equal(commands.submit("/quit"), true);
  assert.ok(detached);
  assert.equal(parseCommand("/tmp/path with spaces"), undefined);
  assert.equal(parseCommand("first line\n/model"), undefined);
  assert.deepEqual(nextScopedModel(controls, 1), reasoning);
  assert.deepEqual(nextScopedModel(controls, -1), reasoning);
  assert.equal(nextScopedModel({ ...controls, cycleModels: [first, other] }, 1), undefined);
  assert.equal(commands.input("durable.followUp"), false);
  controls.followUp = true;
  assert.equal(commands.input("durable.followUp"), true);
  assert.deepEqual(applied, { type: "followUp", content: "pasted draft\nline two" });
});

test("copyable text comes from the last complete answer, not thinking, partials or tool output", () => {
  initTheme("dark");
  const transcript = createTranscript({ requestRender() {} }, "/", { addToHistory() {} });
  assert.equal(transcript.lastAnswer(), "");
  transcript.append(say([fauxThinking("hidden"), fauxText("First line\n"), fauxText("Second line")]));
  transcript.append(say("cut off", { stopReason: "length" }));
  transcript.append({ role: "toolResult", toolCallId: "fixture", toolName: "preview_card", content: [fauxText("not an answer")] });
  transcript.update({ partial: say("still streaming"), tools: [] });
  assert.equal(transcript.lastAnswer(), "First line\n\nSecond line");
});

async function fixture(t) {
  const dir = await mkdtemp(join(tmpdir(), "durable-ui-controls-"));
  const faux = fauxProvider({ models: [first, { ...reasoning, reasoning: true }] });
  const alternate = fauxProvider({ provider: other.provider, models: [other] });
  const models = createModels();
  models.setProvider(faux.provider);
  models.setProvider(alternate.provider);
  const catalog = [...faux.models, ...alternate.models];
  let available = catalog, now = Date.now();
  let harness;
  t.after(async () => {
    try { await harness?.close(context); }
    finally { await rm(dir, { recursive: true, force: true }); }
  });
  const tool = defineTool({ name: "fixture_tool", description: "Create a tool boundary", parameters: obj({}),
    callers: ["model"], replay: "safe", execute: async () => ({}),
  });
  const registry = createRegistry();
  registry.install(defineExtension({ name: "test", tools: [tool] }));
  harness = await Harness.open(await openNodeSqliteStorage(join(dir, "fixture.sqlite")), { models, registry,
    settings: { compaction: { enabled: false, keepRecentTokens: 100 } },
  }, context);
  const root = await harness.root(context, { agent: { model: { provider: first.provider, modelId: first.id },
    thinkingLevel: "off", tools: [tool],
  } });
  const adapter = fixtureControls({ harness, root, context, models, available: () => available, cycleModels: catalog,
    defaultThinking: (_target, previous) => previous, now: () => now,
  });
  async function read() {
    const { items } = await root.entries({ order: "descending" }, 1, undefined, context);
    return adapter.read(items[0]?.id ?? 0, await harness.snapshot(LiveDoc, root.id, context));
  }
  return { root, faux, alternate, adapter, read, models, setCatalog: value => { available = value; }, catalog,
    expire: () => { now += 6 * 60_000; } };
}

test("settings commit conditionally and the next request uses the committed model and thinking level", { timeout: 12_000 }, async t => {
  const { root, faux, read, adapter, catalog, setCatalog } = await fixture(t);
  const original = await read();
  assert.equal(original.session.tokens, 0);
  assert.match(await original.submit(select(reasoning)), /reasoning/);
  await assert.rejects(original.submit(select(first)), /settings changed/);
  const version = await read();
  setCatalog(catalog.filter(model => model.id !== reasoning.id));
  await assert.rejects(version.submit(think("low")), /model is not available/);
  setCatalog(catalog);
  await assert.rejects(version.submit(think("max")), /thinking level is not available/);
  await version.submit(think("low"));
  assert.equal(faux.state.callCount, 0);
  const started = Promise.withResolvers(), release = Promise.withResolvers();
  faux.setResponses([async (_ctx, options, _state, model) => {
    started.resolve({ model: model.id, thinking: options.reasoning });
    await release.promise;
    return say("ok");
  }]);
  try {
    await adapter.input("test settings", "steer");
    assert.deepEqual(await started.promise, { model: reasoning.id, thinking: "low" });
    const busy = await read();
    await assert.rejects(busy.submit(think("off")), /idle/);
    await assert.rejects(busy.submit(select(other)), /idle/);
    await assert.rejects(busy.submit({ type: "compact" }), /idle/);
    assert.equal(faux.state.callCount, 1);
  } finally { release.resolve(); }
  await root.waitForIdle(context);
  assert.equal((await read()).model.thinkingLevel, "low");
  assert.ok((await read()).session.tokens > 0);
});

test("cross-provider review is exact, expiring, and cannot be reused after a write", { timeout: 12_000 }, async t => {
  const { root, faux, alternate, adapter, read, expire } = await fixture(t);
  const before = await read();
  const ignored = await before.submit(select(other));
  assert.match(ignored.lines.join("\n"), /context to the new provider/);
  assert.equal(await ignored.submit(false), "Provider unchanged.");
  const stale = await before.submit(select(other));
  faux.setResponses([say("same provider")]);
  await adapter.input("advance conversation", "steer");
  await root.waitForIdle(context);
  await assert.rejects(stale.submit(true), /conversation changed/);
  assert.equal(alternate.state.callCount, 0);
  const snapshot = await read();
  const expiring = await snapshot.submit(select(other));
  expire();
  await assert.rejects(expiring.submit(true), /expired/);
  const current = await snapshot.submit(select(other));
  await current.submit(true);
  assert.equal((await read()).model.provider, other.provider);
  await assert.rejects(current.submit(true), /settings changed/);
  assert.equal(alternate.state.callCount, 0);
  alternate.setResponses([say("new provider")]);
  await adapter.input("confirmed", "steer");
  await root.waitForIdle(context);
  assert.equal(alternate.state.callCount, 1);
});

test("steering lands at a tool boundary; follow-up waits for the final boundary; manual compaction is recorded", { timeout: 12_000 }, async t => {
  const { root, faux, read, adapter } = await fixture(t);
  const compact = { type: "compact", instructions: "Keep the queue example" };
  assert.equal(await (await read()).submit(compact), "Nothing to compact yet.");
  const started = Promise.withResolvers(), release = Promise.withResolvers();
  faux.setResponses([async () => {
    started.resolve();
    await release.promise;
    return say([fauxToolCall("fixture_tool", {})], { stopReason: "toolUse" });
  }, say("second answer ".repeat(90)), say("third answer ".repeat(90)), say("summary")]);
  try {
    await adapter.input("first ".repeat(120), "steer");
    await started.promise;
    assert.equal(await (await read()).submit({ type: "followUp", content: "follow-up" }), "Follow-up queued.");
    assert.equal(await adapter.input("steering", "steer"), "Steering input queued.");
    assert.equal((await read()).session.queued, 2);
  } finally { release.resolve(); }
  await root.waitForIdle(context);
  const { items } = await root.entries({ order: "ascending" }, 30, undefined, context);
  const inputs = items.flatMap(entry => entry.model ?? []).filter(message => message.role === "user")
    .map(message => typeof message.content === "string" ? message.content : message.content[0].text);
  assert.deepEqual(inputs.slice(-2), ["steering", "follow-up"]);
  assert.equal(await (await read()).submit(compact), "Context compacted.");
  const entries = await root.entries({ order: "descending" }, 1, undefined, context);
  assert.equal(entries.items[0].kind, CompactionEntry.kind);
});
