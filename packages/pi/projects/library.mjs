import { execFile } from "node:child_process";
import { constants } from "node:fs";
import { access, realpath, stat } from "node:fs/promises";
import { basename, delimiter, isAbsolute, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { libraryUrl } from "./dashboard-server.mjs";
import { libraryApp, libraryId } from "./library-pane.mjs";
import { api, assertLocal, inspect, isId, localServer, located, panes, view } from "./rex-home.mjs";

const shell = "com.superlogical.terminal.shell";
const helper = fileURLToPath(new URL("./library-pane.mjs", import.meta.url));
const probe = promisify(execFile);

async function executable(path) {
  await access(path, constants.X_OK);
  const resolved = await realpath(path);
  return (await stat(resolved)).isFile() ? resolved : undefined;
}

export async function findLeaf(env = process.env) {
  const run = async (bin, args) => (await probe(bin, args, { env, timeout: 2000, killSignal: "SIGKILL", maxBuffer: 4096 })).stdout.trim();
  const path = (env.PATH ?? "").split(delimiter).filter(isAbsolute);
  const find = async (name) => {
    for (const dir of path) {
      const bin = await executable(join(dir, name)).catch(() => undefined);
      if (bin) return bin;
    }
  };
  try {
    let leaf = await find("leaf");
    if (!leaf || basename(leaf) === "mise") {
      // Pi may have inherited its PATH before Leaf was installed. A direct
      // lookup also resolves a mise shim without invoking its install hooks.
      const mise = leaf ?? await find("mise");
      if (!mise) return;
      const selected = await run(mise, ["which", "leaf"]);
      if (!isAbsolute(selected)) return;
      leaf = await executable(selected);
    }
    if (!leaf || basename(leaf) !== "leaf" || !/^leaf \d+\.\d+\.\d+(?:[-+][\w.-]+)?$/.test(await run(leaf, ["--version"]))) return;
    const webkit = await run(leaf, ["browser", "--check"]);
    if (isAbsolute(webkit) && basename(webkit) === "leaf-webkit-host" && await executable(webkit)) return leaf;
  } catch { /* Missing or incompatible Leaf; leave the existing browser path available. */ }
}

/** Open or locate a pane in the anchor's current tab, never by a name alone. */
export async function openLibrarySplit({ exec, anchor, file, project, node = process.execPath,
  platform = process.platform, leafPath = findLeaf, wait = delay }) {
  if (!anchor || platform !== "darwin") return false;
  const server = await localServer(exec);
  const source = await inspect(exec, anchor);
  assertLocal(source, server);
  const session = source.session_id;
  const window = source.block.window_id;
  const id = libraryId(file, project);
  const label = `Pi Library · ${project ?? "All projects"}`;
  const call = (method, args) => api(exec, method, args, session);
  const blockCall = (block_id, method) => call("block.method", { block_id, method });

  async function snapshot() {
    const state = await view(exec, session);
    const tab = located(state, source);
    if (!tab.layers[0].blocks.some(block => block.block_id === anchor)) {
      throw new Error("Open the Library from a tiled Rex pane.");
    }
    const terminals = panes(tab).filter(block => block.block_id !== anchor && block.flavor === shell && block.host_id === server.host_id);
    return { state, tab, terminals };
  }

  async function discover(terminals) {
    const matching = await Promise.all(terminals.map(async ({ block_id: block, label: name }) => {
      const status = await blockCall(block, "program_status");
      const record = status.records.find(record => record.app === libraryApp && record.id === id);
      if (record && ["working", "idle"].includes(record.state)) {
        const { child, foreground } = await blockCall(block, "process");
        if (child && record.owner && [child, foreground].some(proc =>
          proc?.pid === record.owner.pid && proc.name === record.owner.name)) return { block, ready: record.state === "idle" };
      }
      // Even a same-label block with no status may still be starting. Never
      // take it over (or open a duplicate) without knowing what it is.
      if (name === label && !status.records.some(record => record.app === libraryApp && record.id !== id)) return { block, ready: false };
    }));
    const candidates = matching.filter(Boolean);
    if (candidates.length > 1) throw new Error("Multiple Library panes match; check this Rex tab before retrying.");
    return candidates[0];
  }

  // Older Rex servers cannot report a helper's readiness. Don't launch a
  // split we wouldn't be able to verify even if Leaf works.
  if (!Array.isArray((await blockCall(anchor, "program_status"))?.records)) return false;
  let current = await snapshot();
  let candidate = await discover(current.terminals);
  let created;
  if (!candidate) {
    const leaf = await leafPath();
    if (!leaf) return false;
    // Check again after probing Leaf. The revision makes concurrent creates
    // idempotent but lets a closed pane be reopened with a new operation key.
    current = await snapshot();
    candidate = await discover(current.terminals);
    if (!candidate) {
      try {
        const result = await call("session.new_split", {
          anchor_id: anchor, direction: "horizontal", side: "after", ratio: 0.55, focus: false,
          idempotency_key: `pi-library:${window}:${id}:${current.state.revision}`,
          layout: { block: { flavor: shell, label, options: {
            shell: "none", command: [node, helper, leaf, file, ...(project ? [project] : [])],
            exit: { quick_exit_threshold_ms: 0 },
          } } },
        });
        if (result.anchor_id === anchor && result.block_ids?.length === 1 && isId(result.block_ids[0], "block")) {
          created = result.block_ids[0];
        }
      } catch { /* Rex may have placed it anyway. Reconcile; do not reissue the split. */ }
    }
  }

  for (let attempt = 0; attempt <= 24; attempt++) {
    if (candidate?.ready) {
      const target = await inspect(exec, candidate.block);
      assertLocal(target, server);
      if (target.session_id !== session || target.block.window_id !== window || target.block.placement !== "placed") {
        throw new Error("The Library pane moved; check the Rex tab before retrying.");
      }
      await call("session.focus_block", { block_id: candidate.block });
      const { state, tab } = await snapshot();
      if (state.active_window_id !== window || tab.focused_block_id !== candidate.block) {
        throw new Error("Rex did not confirm focus of the Library pane.");
      }
      return true;
    }
    if (attempt > 0 && created && !current.terminals.some(block => block.block_id === created)) break;
    if (attempt === 24) break;
    await wait(250);
    current = await snapshot();
    const pending = created ?? candidate?.block;
    candidate = await discover(current.terminals.filter(block => pending
      ? block.block_id === pending : block.label === label));
  }
  throw new Error("The Library split did not become ready. Check `leaf browser --check` and close any stopped Library pane in Rex before retrying.");
}

export async function showProjectLibrary({ openSplit, exec, anchor, project, dashboard, active, notify }) {
  if (anchor) {
    try {
      if (await openSplit()) {
        if (active()) notify("Project Library is open in Rex.", "info");
        return;
      }
    } catch {
      if (active()) notify("Could not open or verify the Rex Library pane. Check the pane and `leaf browser --check` before retrying; trying your browser instead.", "warning");
    }
  }
  if (!active()) return;
  const server = await dashboard();
  if (!active()) return;
  if (anchor) {
    try {
      await exec(["open", libraryUrl(server.url, project, true)]);
      if (active()) notify("Project library opened in your browser.", "info");
      return;
    } catch {
      // Rex's stderr can include the private URL. Never echo it in a warning.
      if (active()) notify("Rex could not open the forwarded library. Check Remote Control on the viewing Rex app.", "warning");
    }
  }
  if (active()) notify(`Private library link (on this Pi host): ${libraryUrl(server.url, project)}`, "info");
}
