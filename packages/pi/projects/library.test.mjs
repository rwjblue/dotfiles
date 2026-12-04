import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { findLeaf, openLibrarySplit, showProjectLibrary } from "./library.mjs";
import { libraryApp, libraryId } from "./library-pane.mjs";

const rexId = (kind, n) => `${kind}:00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const session = rexId("session", 1), window = rexId("window", 1), otherWindow = rexId("window", 2);
const anchor = rexId("block", 1);
const shell = "com.superlogical.terminal.shell";
const file = "/scratch/registry/board.sqlite";

function fixture() {
  const host_id = "local-host";
  const blocks = new Map([[anchor, { block_id: anchor, window_id: window, host_id, flavor: shell }]]);
  let revision = 0, focus = anchor, next = 2;
  const creates = [], focuses = [];
  const operations = new Map();
  const flags = { dead: false, lostReply: false, invalidProcess: false, remote: false };
  const block = (id) => blocks.get(id);
  function tab(window_id) {
    const nodes = [...blocks.values()].filter(block => block.window_id === window_id);
    const layout = nodes.map(({ block_id }) => ({ block_id })).reduce((before, after) => ({ split: { before, after } }));
    return { window_id, focused_block_id: focus, layers: [{ kind: "tiled", layout, blocks: nodes }] };
  }
  const exec = async (args) => {
    if (args[0] === "whoami") return { endpoint: flags.remote ? "tcp://host" : "unix:///scratch/rex.sock", host_id };
    if (args[0] === "block") {
      const state = block(args.at(-1));
      assert.ok(state);
      return { session_id: session, block: { ...state, placement: "placed" } };
    }
    assert.deepEqual(args.slice(0, 4), ["api", "call", "-s", session]);
    const method = args[4];
    const { block_id, ...data } = JSON.parse(args[5]);
    if (method === "session.view") {
      return { session_id: session, active_window_id: window, revision,
        windows: [...new Set([...blocks.values()].map(b => b.window_id))].map(tab) };
    }
    if (method === "block.method") {
      const pane = block(block_id);
      assert.ok(pane);
      if (data.method === "process") return { child: flags.invalidProcess ? null : { name: "node", pid: 23 } };
      assert.equal(data.method, "program_status");
      return { records: pane.marker ? [{ id: pane.marker, app: libraryApp, state: "idle", owner: { name: "node", pid: 23 } }] : [] };
    }
    if (method === "session.focus_block") {
      assert.equal(block(block_id)?.window_id, window);
      focus = block_id;
      focuses.push(block_id);
      return {};
    }
    assert.equal(method, "session.new_split");
    if (operations.has(data.idempotency_key)) return operations.get(data.idempotency_key);
    creates.push(data);
    const id = rexId("block", next++);
    const { label, options } = data.layout.block;
    if (!flags.dead) blocks.set(id, { block_id: id, window_id: window, host_id, flavor: shell, label,
      marker: libraryId(options.command[3], options.command[4]) });
    revision++;
    const result = { anchor_id: anchor, block_ids: [id] };
    operations.set(data.idempotency_key, result);
    if (flags.lostReply) throw new Error("Timed out after creating the split");
    return result;
  };
  const open = (project, extra = {}) => openLibrarySplit({ exec, anchor, file, project, platform: "darwin", node: "/path/to/node",
    leafPath: async () => "/path/to/leaf", wait: async () => {}, ...extra });
  return { open, creates, focuses, flags, block, move: (id) => { block(id).window_id = otherWindow; revision++; },
    close: (id) => { blocks.delete(id); revision++; } };
}

test("opens and reuses a right split in this tab, independently for project and all", async () => {
  const { open, creates, focuses, block, close, move } = fixture();
  assert.equal(await open("release"), true);
  const { anchor_id, direction, side, ratio, focus, layout } = creates[0];
  assert.deepEqual({ anchor_id, direction, side, ratio, focus }, { anchor_id: anchor, direction: "horizontal", side: "after", ratio: 0.55, focus: false });
  const { label, flavor, options } = layout.block;
  assert.equal(label, "Pi Library · release");
  assert.equal(flavor, shell);
  assert.equal(options.shell, "none");
  assert.match(options.command[1], /[/\\]library-pane\.mjs$/);
  assert.deepEqual(options.command.slice(2), ["/path/to/leaf", file, "release"]);
  assert.equal(options.env, undefined);
  assert.doesNotMatch(JSON.stringify(creates), /https?:\/\/|Bearer/);

  const release = focuses.at(-1);
  block(release).label = "Renamed by the user";
  assert.equal(await open("release"), true);
  assert.equal(focuses.at(-1), release);
  assert.equal(creates.length, 1);
  assert.equal(await open(), true);
  const all = focuses.at(-1);
  assert.notEqual(all, release);
  assert.equal(creates[1].layout.block.label, "Pi Library · All projects");
  assert.equal(await open(), true);
  assert.equal(focuses.at(-1), all);
  assert.equal(creates.length, 2);
  close(all);
  assert.equal(await open(), true);
  assert.notEqual(focuses.at(-1), all);
  move(release);
  assert.equal(await open("release"), true);
  assert.notEqual(focuses.at(-1), release);
  assert.equal(creates.length, 4);
});

test("reconciles a lost creation reply, never focusing a stopped or unverified process", async () => {
  const { open, creates, focuses, flags } = fixture();
  flags.lostReply = true;
  assert.equal(await open("release"), true);
  const first = focuses[0];
  flags.invalidProcess = true;
  await assert.rejects(open("release"), /did not become ready/);
  assert.deepEqual(focuses, [first]);
  assert.equal(creates.length, 1);
  await assert.rejects(open("different", { leafPath: async () => { throw new Error("no install"); } }), /no install/);
  flags.invalidProcess = false;
  flags.dead = true;
  await assert.rejects(open("different"), /did not become ready/);
  assert.equal(creates.length, 2, "one new split attempt, not a blind retry");
});

test("falls back without starting anything outside local macOS Rex with usable Leaf", async () => {
  const { open, flags, creates } = fixture();
  assert.equal(await open(undefined, { platform: "linux" }), false);
  assert.equal(await open(undefined, { anchor: undefined }), false);
  assert.equal(await open(undefined, { leafPath: async () => undefined }), false);
  flags.remote = true;
  await assert.rejects(open(), /local Rex/);
  assert.deepEqual(creates, []);
});

test("only a compatible Leaf is selected and a PATH collision is not bypassed", { skip: process.platform === "win32" }, async (t) => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "pi-leaf-path-")));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const leaf = join(dir, "leaf"), helper = join(dir, "leaf-webkit-host");
  const script = (path, content) => { writeFileSync(path, `#!/bin/sh\n${content}\n`); chmodSync(path, 0o700); };
  const env = { PATH: dir };
  assert.equal(await findLeaf(env), undefined);
  script(leaf, "echo 'Leaf by Other Vendor'");
  assert.equal(await findLeaf(env), undefined);
  script(leaf, `case "$*" in\n  --version) echo 'leaf 0.20.3';;\n  'browser --check') echo '${helper}';;\nesac`);
  assert.equal(await findLeaf(env), undefined);
  script(helper, "exit 0");
  assert.equal(await findLeaf(env), leaf);
  const bin = join(dir, "bin");
  const alias = join(bin, "mise");
  const shim = join(bin, "leaf");
  mkdirSync(bin);
  const inherited = { PATH: bin };
  script(alias, `if [ "$*" = "which leaf" ]; then echo '${leaf}'; else exit 1; fi`);
  assert.equal(await findLeaf(inherited), leaf, "a pre-install PATH can resolve Leaf through mise");
  symlinkSync(alias, shim);
  assert.equal(await findLeaf(inherited), leaf, "the shim is not the executable passed to Rex");
  rmSync(shim);
  script(shim, "echo 'Leaf by Other Vendor'");
  assert.equal(await findLeaf(inherited), undefined, "an unrelated Leaf on PATH takes precedence");
});

test("keeps Rex forwarding and the private link as fallbacks without echoing Rex errors", async () => {
  const notices = [], args = [];
  const url = "http://127.0.0.1:1234/#private-fragment";
  let servers = 0;
  const options = { openSplit: async () => true, active: () => true, anchor, project: "release",
    exec: async (command) => { args.push(command); },
    dashboard: async () => { servers++; return { url }; }, notify: (text, type) => notices.push({ text, type }) };
  await showProjectLibrary(options);
  assert.equal(servers, 0);
  assert.deepEqual(args, []);
  await showProjectLibrary({ ...options, openSplit: async () => false });
  assert.deepEqual(args, [["open", "http://localhost:1234/?view=library&project=release#private-fragment"]]);
  await showProjectLibrary({ ...options, openSplit: async () => { throw new Error("split failed"); },
    exec: async () => { throw new Error(`Rex could not open ${url}`); } });
  assert.ok(notices.every(n => n.type !== "warning" || !n.text.includes("private-fragment")));
  assert.match(notices.at(-1).text, /Private library link.*127\.0\.0\.1.*#private-fragment/);
  await showProjectLibrary({ ...options, anchor: undefined, openSplit: async () => assert.fail("non-Rex split") });
  assert.match(notices.at(-1).text, /Private library link/);
});
