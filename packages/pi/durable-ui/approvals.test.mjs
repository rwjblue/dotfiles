import assert from "node:assert/strict";
import { test } from "node:test";
import { setImmediate as settle } from "node:timers/promises";
import { ProcessTerminal, stripTerminalSequences, TuiMainScreen } from "@earendil-works/pi-tui";
import { runDurableChat } from "./index.mjs";

// Drive the real chat component without taking over stdin or a physical terminal.
async function chat(t) {
  const tty = Object.getOwnPropertyDescriptor(process.stdin, "isTTY");
  Object.defineProperty(process.stdin, "isTTY", { value: true, configurable: true });
  t.after(() => {
    if (tty) Object.defineProperty(process.stdin, "isTTY", tty);
    else delete process.stdin.isTTY;
  });
  const width = 60, height = 14;
  let root, poll, pending;
  const submissions = [];
  t.mock.method(TuiMainScreen.prototype, "setFocus", component => { root = component; });
  for (const method of ["start", "stop", "requestRender"]) t.mock.method(TuiMainScreen.prototype, method, () => {});
  for (const method of ["setTitle", "setProgramStatus"]) t.mock.method(ProcessTerminal.prototype, method, () => {});
  t.mock.getter(ProcessTerminal.prototype, "columns", () => width);
  t.mock.getter(ProcessTerminal.prototype, "rows", () => height);
  t.mock.method(globalThis, "setInterval", callback => { poll = callback; });
  const quit = runDurableChat({ title: "Approval fixture", cwd: "/fixture",
    read: async () => ({ cursor: 0, messages: [], partial: null, tools: [], approval: pending,
      label: "Fixture", program: { state: "idle" } }),
    submit: () => assert.fail("Approval keys must not submit editor input"),
  });
  t.after(quit);
  await settle();
  return {
    submissions,
    async show(id, key, lines) {
      pending = { id, key, lines, title: `Approval ${id}/${key}`, deny: true,
        submit: allow => { submissions.push({ id, key, allow }); return "Decision sent."; },
      };
      poll();
      await settle();
    },
    press: key => root.handleInput(key),
    frame: () => root.render(width).map(stripTerminalSequences).join("\n"),
  };
}

test("a replacement approval must render and complete its own review before submission", async t => {
  const ui = await chat(t);
  await ui.show("tool", "v1", ["old args"]);
  assert.match(ui.frame(), /y approve/);
  await ui.show("tool", "v2", Array.from({ length: 9 }, (_, index) => `new args ${index + 1}`));
  ui.press("y");
  assert.deepEqual(ui.submissions, [], "the old frame cannot authorize the replacement");
  let page = ui.frame();
  assert.match(page, /Approval tool\/v2 · 1–4\/9/);
  assert.doesNotMatch(page, /old args|y approve/);
  ui.press("y");
  assert.deepEqual(ui.submissions, [], "the first page is insufficient");
  for (let i = 0; i < 2; i++) {
    ui.press("\x1b[6~"); // Page down.
    page = ui.frame();
  }
  assert.match(page, /y approve/);
  ui.press("y");
  await settle();
  assert.deepEqual(ui.submissions, [{ id: "tool", key: "v2", allow: true }]);
  assert.doesNotMatch(ui.frame(), /y approve/, "an approval just submitted is not shown again");
});

test("Escape suppresses only the exact approval, not a new revision or ID", async t => {
  const ui = await chat(t);
  await ui.show("tool", "v1", ["old args"]);
  assert.match(ui.frame(), /Approval tool\/v1/);
  ui.press("\x1b");
  await ui.show("tool", "v1", ["old args"]);
  assert.doesNotMatch(ui.frame(), /Approval tool\/v1/);
  await ui.show("tool", "v2", ["changed args"]);
  assert.match(ui.frame(), /Approval tool\/v2/);
  await ui.show("replacement", "v2", ["another approval"]);
  const page = ui.frame();
  assert.match(page, /Approval replacement\/v2/);
  assert.doesNotMatch(page, /changed args/);
  ui.press("n");
  await settle();
  assert.deepEqual(ui.submissions, [{ id: "replacement", key: "v2", allow: false }]);
});
