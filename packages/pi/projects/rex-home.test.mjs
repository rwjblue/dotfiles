import assert from "node:assert/strict";
import test from "node:test";
import { adoptCoordinator, exposeBlock, focusProjectChat } from "./rex-home.mjs";

const id = (kind, n) => `${kind}:00000000-0000-0000-0000-${String(n).padStart(12, "0")}`;
const src = id("session", 1), home = id("session", 2);
const old = id("window", 1), other = id("window", 2), temporary = id("window", 3);
const chat = id("block", 1), neighbor = id("block", 2), stub = id("block", 3);
const host = "local-host";
const key = "persistent lease";
const localPrincipal = { kind: "peer", transport: "unix", uid: 501 };
const pane = (block_id, extra) => ({ block_id, host_id: host, ...extra });
const layer = (kind, blocks) => ({ kind, blocks, layout: blocks.reduce((tree, p) => (
  tree ? { split: { before: tree, after: { block_id: p.block_id } } } : { block_id: p.block_id }
), null) });
const tab = (window_id, label, ...panes) => ({ window_id, label, focused_block_id: panes[0]?.block_id,
  layers: [layer("tiled", panes)] });

function fixture({ placed = true, shared = false, floating = false, existing = false, inHome = false } = {}) {
  const windows = placed ? [tab(old, "Shell", pane(chat), ...(shared ? [pane(neighbor)] : []))] : [tab(old, "Shell", pane(neighbor))];
  if (floating) windows[0].layers.push({ ...layer("floating", [pane(neighbor)]), state: "minimized" });
  const sessions = new Map([[src, { session_id: src, label: "Personal", windows, active_window_id: old, revision: 2 }]]);
  const addHome = () => sessions.set(home, { session_id: home, label: "Project", windows: [], revision: 0 });
  if (existing || inHome) {
    addHome();
    sessions.get(home).windows = [tab(other, "Existing", pane(id("block", 4)))];
    sessions.get(home).active_window_id = other;
    if (inHome) {
      sessions.get(home).windows.push(windows.shift());
      sessions.get(src).active_window_id = null;
    }
  }
  const f = { sessions, calls: [], server: { endpoint: "unix:///local", host_id: host, principal: localPrincipal },
    clients: [], actions: [{ name: "session.select" }], detached: new Map([[chat, inHome ? home : src]]) };
  const locate = block => {
    for (const session of sessions.values()) {
      for (const window of session.windows) {
        const item = window.layers.flatMap(l => l.blocks).find(p => p.block_id === block);
        if (item) return { session_id: session.session_id, block: { ...item, placement: "placed", window_id: window.window_id } };
      }
    }
    const session = f.detached.get(block);
    if (session) return { session_id: session, block: pane(block, { placement: "detached" }) };
    throw new Error("missing block");
  };
  f.exec = async argv => {
    if (argv[0] === "whoami") return f.server;
    if (argv[0] === "block") {
      assert.deepEqual(argv, ["block", "inspect", "-s", argv.at(-1), "--json", "--", argv.at(-1)]);
      return locate(argv.at(-1));
    }
    if (argv[0] === "client") return { clients: f.clients };
    if (argv[0] === "-C") {
      f.calls.push(argv);
      if (argv[2] === "actions") return { actions: f.actions };
      if (f.refusal) throw new Error(f.refusal);
      return null;
    }
    assert.deepEqual(argv.slice(0, 2), ["api", "call"]);
    const method = argv.at(-2), args = JSON.parse(argv.at(-1));
    const session = argv[2] === "-s" ? sessions.get(argv[3]) : null;
    const window = session?.windows.find(w => w.window_id === args.window_id);
    f.calls.push([method, args, session?.session_id]);
    if (f.override) {
      const response = f.override(method, args, session);
      if (response !== undefined) return response;
    }
    if (method === "session.create") {
      if (!sessions.has(home)) addHome();
      return { session_id: home };
    }
    if (!session) throw new Error("missing session");
    if (method === "session.view") return structuredClone(session);
    session.revision++;
    if (method === "session.new_window") {
      const { label, flavor } = args.layout.block;
      session.windows.push(tab(temporary, args.window_label, pane(stub, { label, flavor })));
      assert.equal(args.focus, false);
      return { window_id: temporary, block_ids: [stub] };
    }
    if (method === "session.move_block") {
      assert.deepEqual(args, { block_id: chat, anchor_block_id: stub });
      const current = locate(chat);
      if (current.block.placement === "placed") {
        const source = session.windows.find(w => w.window_id === current.block.window_id);
        source.layers = source.layers.map(l => layer(l.kind, l.blocks.filter(p => p.block_id !== chat)));
      }
      const destination = session.windows.find(w => w.window_id === temporary);
      destination.layers[0] = layer("tiled", [...destination.layers[0].blocks, pane(chat)]);
      if (f.moveTimeout) throw new Error("move reply lost");
    } else if (method === "block.close") {
      assert.deepEqual(args, { block_id: stub, keep_last: true });
      const destination = session.windows.find(w => w.window_id === temporary);
      destination.layers[0] = layer("tiled", [pane(chat)]);
      return { block_id: stub };
    } else if (method === "session.transfer_window") {
      assert.equal(args.focus, false);
      session.windows.splice(session.windows.indexOf(window), 1);
      const destination = sessions.get(args.to_session_id);
      const index = args.before_window_id ? destination.windows.findIndex(w => w.window_id === args.before_window_id) : destination.windows.length;
      destination.windows.splice(index, 0, window);
    } else if (method === "session.set_window_label") {
      window.label = args.label;
    } else if (method === "session.move_window") {
      session.windows.splice(session.windows.indexOf(window), 1);
      session.windows.splice(session.windows.findIndex(w => w.window_id === args.before_window_id), 0, window);
    } else if (method === "session.focus_block") {
      const target = session.windows.find(w => w.window_id === locate(args.block_id).block.window_id);
      target.focused_block_id = args.block_id;
      session.active_window_id = target.window_id;
    } else {
      assert.fail(`Unexpected call: ${argv}`);
    }
    return {};
  };
  f.adopt = options => adoptCoordinator({ exec: f.exec, name: "Project", block: chat, key,
    remember: value => { f.calls.push(["remember", value]); }, ...options });
  f.expose = () => exposeBlock({ exec: f.exec, block: chat, label: "Worker", key });
  f.focus = (anchor = neighbor) => focusProjectChat({ exec: f.exec, block: chat, anchor });
  f.writes = () => f.calls.filter(([method]) => method !== "session.view");
  return f;
}

test("adopts a solo coordinator by full ID; persists before inspecting the new session; retries by the same key", async () => {
  const f = fixture();
  await assert.rejects(f.adopt({ remember: () => { throw new Error("registry down"); } }), /registry down/);
  assert.deepEqual(f.calls.map(([method]) => method), ["session.create"]);
  assert.equal(await f.adopt(), home);
  assert.deepEqual(f.calls[0], f.calls[1]);
  assert.deepEqual(f.calls[2], ["remember", home]);
  assert.deepEqual(f.writes().map(([method]) => method), ["session.create", "session.create", "remember",
    "session.transfer_window", "session.set_window_label"]);
  assert.equal(f.sessions.get(home).windows[0].window_id, old);
  assert.equal(f.sessions.get(home).windows[0].label, "Coordinator");
  const writes = f.writes().length;
  assert.equal(await f.adopt({ sessionId: home }), home);
  assert.equal(f.writes().length, writes);
});

for (const layout of ["shared", "floating"]) {
  test(`adopts only the coordinator when its tab has ${layout} panes`, async () => {
    const f = fixture({ [layout]: true, existing: true });
    assert.equal(await f.adopt({ sessionId: home }), home);
    assert.deepEqual(f.writes().map(([method]) => method), ["session.new_window", "session.move_block", "block.close", "session.transfer_window"]);
    const transfer = f.writes().at(-1)[1];
    assert.deepEqual(transfer, { window_id: temporary, to_session_id: home, focus: false, before_window_id: other });
    assert.deepEqual(f.sessions.get(src).windows[0].layers.flatMap(l => l.blocks.map(p => p.block_id)), [neighbor]);
    assert.deepEqual(f.sessions.get(home).windows.map(w => w.label), ["Coordinator", "Existing"]);
  });
}

test("orders Coordinator first in its existing home without selecting it", async () => {
  const f = fixture({ inHome: true });
  assert.equal(await f.adopt({ sessionId: home }), home);
  assert.deepEqual(f.writes(), [["session.set_window_label", { window_id: old, label: "Coordinator" }, home],
    ["session.move_window", { window_id: old, before_window_id: other }, home]]);
  assert.equal(f.sessions.get(home).active_window_id, other);
});

test("does not transfer a previously solo tab if layout changes before transfer", async () => {
  const f = fixture({ existing: true });
  let sourceViews = 0;
  f.override = (method, args, session) => {
    if (method === "session.view" && session.session_id === src && ++sourceViews === 2) {
      session.windows[0].layers.push(layer("floating", [pane(neighbor)]));
    }
  };
  await assert.rejects(f.adopt({ sessionId: home }), /refusing to transfer/);
  assert.deepEqual(f.writes(), []);
});

test("reveals a parked chat without focus and resumes a lost move reply without duplicate anchors", async () => {
  const f = fixture({ placed: false });
  f.moveTimeout = true;
  await assert.rejects(f.expose(), /move reply lost/);
  const result = await f.expose();
  assert.deepEqual(result, { session_id: src, block: pane(chat, { placement: "placed", window_id: temporary }) });
  assert.deepEqual(f.writes().map(([method]) => method), ["session.new_window", "session.move_block", "block.close"]);
  assert.equal(f.sessions.get(src).windows[1].label, "Worker");
  assert.equal(f.sessions.get(src).active_window_id, old);
  assert.deepEqual(await f.expose(), result);
  assert.equal(f.writes().length, 3);
});

test("moves a legacy worker into its project's session without transferring unrelated panes", async () => {
  const f = fixture({ shared: true, existing: true });
  const opened = await exposeBlock({ exec: f.exec, block: chat, label: "Worker", key: "legacy", targetSession: home });
  assert.equal(opened.session_id, home);
  assert.deepEqual(f.sessions.get(src).windows[0].layers.flatMap(l => l.blocks.map(p => p.block_id)), [neighbor]);
  assert.deepEqual(f.sessions.get(home).windows.map(w => w.label), ["Existing", "Worker"]);
});

test("leaves an already-visible worker and its shared tab alone", async () => {
  const f = fixture({ shared: true });
  assert.equal((await f.expose()).block.window_id, old);
  assert.deepEqual(f.writes(), []);
});

for (const failure of ["no move", "wrong response ID", "unrelated pane", "inconsistent layout"]) {
  test(`does not close anything if moving a parked chat encounters ${failure}`, async () => {
    const f = fixture({ placed: false });
    f.override = (method, args, session) => {
      if (method === "session.new_window" && failure === "wrong response ID") return { window_id: old, block_ids: [neighbor] };
      if (method === "session.move_block" && failure === "no move") return {};
      const target = session?.windows.find(w => w.window_id === temporary);
      if (method === "session.view" && target?.layers[0].blocks.some(p => p.block_id === chat)) {
        if (failure === "unrelated pane") target.layers.push(layer("floating", [pane(id("block", 9))]));
        if (failure === "inconsistent layout") target.layers[0].layout = { block_id: id("block", 9) };
      }
    };
    await assert.rejects(f.expose(), /confirm|pane list/);
    assert.equal(f.writes().some(([method]) => method === "block.close"), false);
  });
}

test("rejects remote/offline mutations and does not replace an inaccessible remembered session", async () => {
  const remote = fixture();
  remote.server.endpoint = "tcp://remote";
  await assert.rejects(remote.adopt(), /local Rex server/);
  const remotePane = fixture();
  remotePane.sessions.get(src).windows[0].layers[0].blocks[0].host_id = "other-host";
  await assert.rejects(remotePane.expose(), /remote Rex pane/);
  const offline = fixture({ existing: true });
  offline.override = (method, args, session) => {
    if (method === "session.view" && session.session_id === home) throw new Error("server offline");
  };
  await assert.rejects(offline.adopt({ sessionId: home }), /offline/);
  assert.deepEqual([...remote.writes(), ...remotePane.writes(), ...offline.writes()], []);
});

const app = (n, sessions, extra) => ({ client_id: id("client", n), info: { kind: "app", label: "Same Name" },
  principal: localPrincipal, session_ids: sessions, ...extra });

test("explicit cross-session focus selects the unique origin app by full ID", async () => {
  const f = fixture({ inHome: true });
  f.sessions.get(src).windows.push(tab(other, "Origin", pane(neighbor)));
  f.clients = [app(1, [home]), app(2, [src]), app(3, [src], { connection_state: "lost" }),
    app(4, [src], { principal: { kind: "paired_device" } }), { info: { kind: "cli" } }];
  assert.match(await f.focus(), /app accepted the request/);
  assert.deepEqual(f.writes(), [["session.focus_block", { block_id: chat }, home],
    ["-C", id("client", 2), "actions", "--json"],
    ["-C", id("client", 2), "do", "session.select", `session_id=${home}`, `window_id=${old}`, "--json"]]);
});

test("same-session focus doesn't call the app", async () => {
  const f = fixture({ shared: true });
  assert.match(await f.focus(), /in this Rex session/);
  assert.deepEqual(f.writes(), [["session.focus_block", { block_id: chat }, src]]);
});

for (const [reason, setup, message, didAsk] of [
  ["ambiguity", f => { f.clients = [app(1, [src]), app(2, [src])]; }, /Multiple Rex apps/, false],
  ["offline apps", f => { f.clients = [app(1, [src], { connection_state: "lost" })]; }, /No Rex app/, false],
  ["a remote app", f => { f.clients = [app(1, [src], { principal: { kind: "paired_device" } })]; }, /local Rex app/, false],
  ["missing action", f => { f.clients = [app(1, [src])]; f.actions = []; }, /does not offer/, false],
  ["Remote Control refusal", f => { f.clients = [app(1, [src])]; f.refusal = "Remote Control is off"; }, /Remote Control is off/, true],
]) {
  test(`cross-session focus gives manual fallback for ${reason}`, async () => {
    const f = fixture({ inHome: true });
    f.sessions.get(src).windows.push(tab(other, "Origin", pane(neighbor)));
    setup(f);
    const status = await f.focus();
    assert.match(status, /Focused the chat in Rex session "Project" .*Switch to that session/);
    assert.match(status, message);
    assert.equal(f.writes().some(argv => argv[2] === "do"), didAsk);
  });
}
