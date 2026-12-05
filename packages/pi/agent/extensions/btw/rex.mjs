import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

const flags = ["--autostart=false", "--timeout", "2s"];
const id = (value, kind) => typeof value === "string" && value.startsWith(kind + ":");

/**
 * @param {{blockId?: string, exec: (args: string[]) => Promise<{code: number, stdout: string}>,
 * signal: AbortSignal, cwd: string, question: string,
 * prepare: (socket: string) => {argv: string[], discard: () => void}}} options
 */
export async function openRexChat({ blockId, exec, signal, cwd, question, prepare }) {
  if (!id(blockId, "block") || signal.aborted || process.platform === "win32") return;
  const run = async (...args) => {
    const { code, stdout } = await exec([...flags, ...args]);
    if (code !== 0) throw new Error("Rex request failed");
    return JSON.parse(stdout);
  };

  let dir, server, peer, layer, child, session, launch;
  let attached, timer, ready = false, closed = false;
  function dispose() {
    if (closed) return;
    closed = true;
    clearTimeout(timer);
    attached?.(false);
    peer?.destroy();
    server?.close();
    if (dir) void rm(dir, { recursive: true, force: true }).catch(() => {});
    signal.removeEventListener("abort", dispose);
  }
  function send(kind, text) {
    if (closed || !peer?.writable) return false;
    peer.write(JSON.stringify({ kind, text }) + "\n");
    return true;
  }

  try {
    // Target the originating tab, not whatever is focused when the call arrives.
    const origin = await run("block", "inspect", "-s", blockId, "--json", "--", blockId);
    session = origin.session_id;
    const window = origin.block?.window_id;
    if (signal.aborted || !id(session, "session") || !id(window, "window")) return;

    // Rex persists terminal argv. Only pass the path to a user-private socket, never the question.
    const prefix = join(tmpdir(), "pi-btw-");
    dir = await mkdtemp(Buffer.byteLength(prefix) < 85 ? prefix : "/tmp/pi-btw-");
    signal.throwIfAborted();
    const socketPath = join(dir, "chat.sock");
    const connected = new Promise((resolve) => { attached = resolve; });
    server = createServer((socket) => {
      if (closed || peer) { socket.destroy(); return; }
      peer = socket;
      socket.unref();
      socket.on("error", () => socket.destroy());
      socket.once("close", () => { if (peer === socket) peer = undefined; });
      // A child can replace its Pi session or reload and reconnect. A normal quit
      // releases the socket immediately; an abrupt close is noticed on next use.
      socket.once("data", (data) => { if (data.length === 1 && data[0] === 0x71) dispose(); });
      attached(true);
    });
    await new Promise((resolve, reject) => {
      server.once("error", reject);
      server.listen(socketPath, () => resolve(undefined));
    });
    server.unref();
    signal.throwIfAborted();
    signal.addEventListener("abort", dispose, { once: true });

    launch = prepare(socketPath);
    const placement = await run("api", "call", "-s", session, "session.new_layer", JSON.stringify({
      window_id: window, focus: true, bounds: [0.19, 0.17, 0.62, 0.64],
      idempotency_key: randomUUID(),
      layout: { block: { flavor: "com.superlogical.terminal.shell", label: "By the way",
        options: { command: launch.argv, shell: "none", cwd } } },
    }));
    layer = placement.layer_id;
    child = placement.block_ids?.[0];
    if (!id(layer, "layer") || !id(child, "block") || closed) return;
    timer = setTimeout(() => attached(false), 6_000);
    if (!await connected || !peer?.writable || closed) return;
    clearTimeout(timer);
    if (question) send("prompt", question);
    ready = true;
    return {
      dispose,
      async focus(text) {
        if (closed) return "gone";
        // Address the block, not the original layer: Rex keeps the ID when it
        // moves to a new tab. Use it as the session target too.
        const { code } = await exec([...flags, "focus", "-s", child, "--", child]);
        if (code !== 0) {
          if (peer?.writable) throw new Error("Could not focus the By the way pane.");
          return "gone";
        }
        return !text || send("draft", text) ? "focused" : "draft-unavailable";
      },
    };
  } catch {
    // A missing or older Rex server still gets the in-Pi fallback.
  } finally {
    if (!ready) {
      dispose();
      if (id(child, "block")) {
        await exec([...flags, "block", "close", "-s", child, "--", child]).catch(() => {});
      } else if (id(layer, "layer")) {
        await run("api", "call", "-s", session, "session.close_layer", JSON.stringify({ layer_id: layer })).catch(() => {});
      }
      launch?.discard();
    }
  }
}
