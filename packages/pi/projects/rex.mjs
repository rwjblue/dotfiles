import { setTimeout as delay } from "node:timers/promises";
import { chatTranscript } from "./resume.mjs";

const inspect = (exec, block) => exec(["block", "inspect", "-s", block, "--json", "--", block]);

export async function parkChat({ exec, block, coordinator }) {
  const current = await inspect(exec, block);
  const parent = await inspect(exec, coordinator);
  if (parent.block?.placement !== "placed") {
    throw new Error("Open the project coordinator before parking its worker.");
  }
  if (current.block?.placement === "detached") return false;
  await exec(["api", "call", "-s", current.session_id, "session.detach_block", JSON.stringify({ block_id: block })]);
  if ((await inspect(exec, block)).block?.placement !== "detached") {
    throw new Error("Rex did not confirm parking this pane.");
  }
  return true;
}

/** @param {{exec:(args:string[])=>Promise<any>, chat:import("./registry.mjs").Chat, anchor?:string,
 * extension:string, node:string, cli:string, agentDir:string, registryDir?:string, sessionDir?:string,
 * begin:(id:string, launch:string)=>boolean, get:(id:string)=>import("./registry.mjs").Chat|undefined,
 * launch:string, fresh?:boolean, focus?:boolean, wait?:typeof delay, targetSession?:string, hidden?:boolean, label?:string}} options */
export async function openChat({ exec, chat, anchor, extension, node, cli, agentDir, registryDir,
  sessionDir, begin, get, launch, fresh = false, focus = true, wait = delay, targetSession = undefined, hidden = false, label = undefined }) {
  if (chat.attached) {
    if (!chat.block) throw new Error("This chat is already open outside Rex.");
    const current = await inspect(exec, chat.block);
    const target = anchor && anchor !== chat.block ? await inspect(exec, anchor) : current;
    const elsewhere = target.session_id !== current.session_id;
    if (current.block?.placement === "detached") {
      if (!anchor) throw new Error("Open the dashboard in Rex to reconnect a parked chat.");
      if (elsewhere) throw new Error("Reconnect this parked chat from its own Rex session.");
      await exec(["api", "call", "-s", current.session_id, "session.move_block",
        JSON.stringify({ block_id: chat.block, anchor_block_id: anchor, direction: "horizontal" })]);
      if ((await inspect(exec, chat.block)).block?.placement !== "placed") throw new Error("Rex did not confirm reconnection.");
    }
    await exec(["focus", "-s", current.session_id, "--", chat.block]);
    if (elsewhere) {
      const session = await exec(["session", "inspect", "--json", "--", current.session_id]).catch(() => null);
      return session?.label
        ? `Selected the chat in Rex session "${session.label}". Switch to that session to continue.`
        : "Selected the chat in another Rex session. Switch to that session to continue.";
    }
    return "Focused the existing chat.";
  }
  if (!anchor && !targetSession) throw new Error("Open Pi in Rex to launch a chat.");
  const server = await exec(["whoami", "--json"]);
  if (!server.endpoint?.startsWith("unix://")) throw new Error("Chat launch requires a local Rex server.");
  const session = targetSession ?? (await inspect(exec, anchor)).session_id;
  if (!session) throw new Error("The target Rex session could not be located.");
  const saved = !fresh || chat.path ? chatTranscript(chat) : undefined;
  if (!begin(chat.id, launch)) throw new Error("A launch is already pending or the chat is open; inspect Rex before retrying.");

  const env = { PI_PROJECTS_LAUNCH: `${chat.id}:${launch}`,
    ...(registryDir ? { PI_PROJECTS_DIR: registryDir } : {}) };
  const args = ["--agent-dir", agentDir, "--extension", extension];
  if (sessionDir) args.push("--session-dir", sessionDir);
  if (chat.mode === "read-only") {
    args.push("--no-extensions", "--no-mcp", "--no-skills", "--no-approve", "--tools", "read,project_report");
  }
  if (saved) args.push("--session", saved);
  else args.push("--name", chat.title, "--session-id", chat.id);
  if (chat.mode === "read-only") args.push("--offline");
  let block;
  try {
    if (hidden) {
      const result = await exec(["api", "call", "-s", session, "session.new_block", JSON.stringify({
        idempotency_key: launch, label: label ?? chat.title, flavor: "com.superlogical.terminal.shell",
        options: { cwd: chat.cwd, shell: "none", env, command: [node, cli, ...args] },
      })]);
      block = result.block_id;
    } else {
      const result = await exec(["window", "new", "--json", "-s", session, "-c", chat.cwd,
        "--shell=none", `--focus=${focus}`, ...Object.entries(env).flatMap(([key, value]) => ["--env", `${key}=${value}`]),
        label ?? `Pi: ${chat.title}`, "--", node, cli, ...args]);
      block = result.block_ids?.[0];
    }
    if (!block) throw new Error("Rex did not return a pane ID.");
  } catch (err) {
    throw new Error(`Could not verify launch of ${chat.title}. Check Rex and /projects before retrying: ${err.message}`);
  }
  // Rex can return a pane before Pi has loaded the extension or even if Pi exits.
  // Keep the launch ticket if we cannot confirm the registry claim.
  for (let attempt = 0; attempt <= 20; attempt++) {
    const claimed = get(chat.id);
    if (claimed?.attached && claimed.block === block) return "Opened the chat in Rex.";
    if (attempt < 20) await wait(125);
  }
  throw new Error(`Rex opened a pane for ${chat.title}, but Pi hasn't attached. Check the pane and /projects before retrying.`);
}
