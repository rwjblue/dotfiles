import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

// Stub Pi's serialization exports so tests run fast and standalone without needing the Pi runtime.
const piStub = `
export function convertToLlm(messages) { return messages; }
export function serializeConversation(messages) {
  return messages.map((m) => {
    const text = typeof m.content === "string"
      ? m.content
      : (m.content || []).filter((p) => p.type === "text").map((p) => p.text).join("\\n");
    return "[" + m.role + "] " + text;
  }).join("\\n");
}
`;
const hooks = registerHooks({
  resolve(specifier, context, next) {
    if (specifier === "@earendil-works/pi-coding-agent") {
      return next(`data:text/javascript,${encodeURIComponent(piStub)}`, context);
    }
    return next(specifier, context);
  },
});
const { default: boundedCompaction, HANDOFF_REGISTRY_SYMBOL } = await import(
  "./agent/extensions/bounded-compaction.ts"
);
hooks.deregister();

function makeHarness({ sessionId = "sess-1", hasAuth = true, responder } = {}) {
  let handler;
  const calls = [];
  const notices = [];
  const pi = {
    on(event, cb) {
      if (event === "session_before_compact") handler = cb;
    },
  };
  boundedCompaction(pi);
  assert.ok(handler, "expected session_before_compact handler");

  const ctx = {
    model: hasAuth ? { provider: "openai", id: "gpt-6.3-astra" } : undefined,
    sessionManager: { getSessionId: () => sessionId },
    modelRegistry: {
      hasConfiguredAuth: () => hasAuth,
      streamSimple(model, context, options) {
        calls.push({ model, context, options });
        return {
          result: () => (responder ? responder(model, context, options) : Promise.resolve({
            stopReason: "stop",
            content: [{ type: "text", text: "## Goal & Constraints\nKeep going.\n## Completed\nDone." }],
            usage: { input: 100, output: 50, totalTokens: 150 },
          })),
        };
      },
    },
    ui: { notify: (...args) => notices.push(args) },
  };

  function makeEvent(overrides = {}) {
    const { preparation: prepOverrides, ...restOverrides } = overrides;
    return {
      type: "session_before_compact",
      reason: "threshold",
      willRetry: false,
      signal: new AbortController().signal,
      branchEntries: [],
      ...restOverrides,
      preparation: {
        firstKeptEntryId: "entry-keep-1",
        messagesToSummarize: [
          { role: "user", content: "Ship phase 1" },
          { role: "assistant", content: [{ type: "text", text: "Working on it" }] },
        ],
        turnPrefixMessages: [],
        isSplitTurn: false,
        tokensBefore: 180_000,
        previousSummary: undefined,
        fileOps: { read: new Set(["a.ts"]), written: new Set(["b.ts"]), edited: new Set(["c.ts"]) },
        settings: { enabled: true, reserveTokens: 16_384, keepRecentTokens: 20_000 },
        ...prepOverrides,
      },
    };
  }

  return {
    calls,
    notices,
    compact: (overrides) => handler(makeEvent(overrides), ctx),
  };
}

test("bounded LLM rewrite uses maxTokens 2500, omits reasoning, strips stock file tags, and handles split turns", async () => {
  const h = makeHarness();
  const result = await h.compact({
    customInstructions: "Keep PR #390 status",
    preparation: {
      firstKeptEntryId: "keep-42",
      isSplitTurn: true,
      turnPrefixMessages: [{ role: "assistant", content: [{ type: "text", text: "Running tests now" }] }],
      previousSummary: "Old notes\n<read-files>\na.ts\nb.ts\n</read-files>\n<modified-files>\nc.ts\n</modified-files>",
    },
  });

  assert.equal(h.calls.length, 1);
  const call = h.calls[0];
  assert.equal(call.options.maxTokens, 2500);
  assert.equal(call.options.cacheRetention, "none");
  assert.equal("reasoning" in call.options, false);

  const userPrompt = call.context.messages[0].content;
  assert.doesNotMatch(userPrompt, /<read-files>/);
  assert.doesNotMatch(userPrompt, /<modified-files>/);
  assert.match(userPrompt, /<in-progress-turn>/);
  assert.match(userPrompt, /Running tests now/);
  assert.match(userPrompt, /Keep PR #390 status/);

  assert.equal(result.compaction.firstKeptEntryId, "keep-42");
  assert.equal(result.compaction.tokensBefore, 180_000);
  assert.equal(result.compaction.details.mode, "bounded-llm");
  assert.match(result.compaction.summary, /bounded-compact #1/);
});

test("fast path uses registered project handoff without calling the LLM and stays distinct across cuts", async () => {
  const registry = globalThis[HANDOFF_REGISTRY_SYMBOL] ?? new Map();
  globalThis[HANDOFF_REGISTRY_SYMBOL] = registry;
  registry.set("sess-fast", () => ({
    path: "/tmp/project/current.md",
    content: "# FT-891 DSP\n- Active: #67 istp-vectors\n- Next: #68 nco-math",
  }));

  try {
    const h = makeHarness({ sessionId: "sess-fast" });
    const r1 = await h.compact({ preparation: { isSplitTurn: false } });
    const r2 = await h.compact({
      preparation: {
        isSplitTurn: true,
        turnPrefixMessages: [{ role: "user", content: "Check batch 67" }],
      },
    });
    assert.equal(h.calls.length, 0);
    assert.equal(r1.compaction.details.mode, "handoff-fast-path");
    assert.match(r1.compaction.summary, /#67 istp-vectors/);
    assert.match(r2.compaction.summary, /In-Progress Turn/);
    assert.notEqual(r1.compaction.summary, r2.compaction.summary);
  } finally {
    registry.delete("sess-fast");
  }
});

test("fast path reads PI_COMPACTION_HANDOFF_FILE env var", async () => {
  const dir = mkdtempSync(join(tmpdir(), "bounded-compact-"));
  const file = join(dir, "current.md");
  writeFileSync(file, "# Env Handoff\n- Lane green");
  const prev = process.env.PI_COMPACTION_HANDOFF_FILE;
  process.env.PI_COMPACTION_HANDOFF_FILE = file;
  try {
    const h = makeHarness({ sessionId: "sess-env" });
    const res = await h.compact();
    assert.equal(h.calls.length, 0);
    assert.equal(res.compaction.details.mode, "handoff-fast-path");
    assert.match(res.compaction.summary, /Env Handoff/);
  } finally {
    if (prev === undefined) delete process.env.PI_COMPACTION_HANDOFF_FILE;
    else process.env.PI_COMPACTION_HANDOFF_FILE = prev;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("consecutive cuts stay bounded even with huge model output and never repeat identical text", async () => {
  const h = makeHarness({
    responder: async () => ({
      stopReason: "stop",
      content: [{ type: "text", text: "X".repeat(25_000) }],
    }),
  });
  const seen = new Set();
  let previousSummary;
  for (let i = 0; i < 5; i++) {
    const res = await h.compact({ preparation: { previousSummary } });
    assert.ok(res.compaction.summary.length <= 10_000, `cut ${i} exceeded cap`);
    assert.equal(seen.has(res.compaction.summary), false, `cut ${i} duplicated summary`);
    seen.add(res.compaction.summary);
    previousSummary = res.compaction.summary;
  }
});

test("LLM error falls back locally instead of throwing to stock compaction", async () => {
  const h = makeHarness({
    responder: async () => { throw new Error("network timeout"); },
  });
  const res = await h.compact();
  assert.equal(res.cancel, undefined);
  assert.equal(res.compaction.details.mode, "local-fallback");
  assert.match(res.compaction.summary, /network timeout/);
  assert.match(res.compaction.summary, /b\.ts/);
  assert.equal(h.notices.length, 1);
});

test("aborted signal cancels compaction cleanly", async () => {
  const controller = new AbortController();
  controller.abort();
  const h = makeHarness();
  const res = await h.compact({ signal: controller.signal });
  assert.deepEqual(res, { cancel: true });
  assert.equal(h.calls.length, 0);
});
