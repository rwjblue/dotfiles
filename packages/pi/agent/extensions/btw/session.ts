import { existsSync, rmSync } from "node:fs";
import { basename, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { getAgentDir, SessionManager, type ExtensionContext } from "@earendil-works/pi-coding-agent";

const child = fileURLToPath(new URL("./child.ts", import.meta.url));

// Capture the selected leaf before Rex calls yield. The independent manager
// may change its own active file when branching, but never the parent's.
export function prepareChild(ctx: ExtensionContext, leaf: string | null | undefined) {
  const source = ctx.sessionManager.getSessionFile();
  const dir = ctx.sessionManager.getSessionDir();
  const model = ctx.model;
  const thinking = ctx.thinkingLevel;
  const standalone = !/^(node|nodejs)$/.test(basename(process.execPath));
  const pi = standalone ? [process.execPath] : [process.execPath, resolve(process.argv[1])];
  return (socket: string) => {
    const argv = [...pi, "--agent-dir", getAgentDir(), "--no-approve", "--no-extensions", "--no-mcp",
      "--no-skills", "--no-prompt-templates", "--tools", "read,grep,find,ls", "-e", child,
      "--btw-socket", socket, "--name", "By the way"];
    if (model) argv.push("--provider", model.provider, "--model", model.id);
    if (thinking) argv.push("--thinking", thinking);

    let file: string | undefined;
    if (!source) {
      // An explicitly in-memory parent should not become a saved side chat.
      argv.push("--no-session");
    } else {
      argv.push("--session-dir", dir);
      if (leaf && existsSync(source)) {
        const copy = SessionManager.open(source, dir);
        if (copy.getEntry(leaf)) file = copy.createBranchedSession(leaf);
        // Pi doesn't write a session that only contains metadata.
        if (file && existsSync(file)) argv.push("--session", file);
      }
    }
    return { argv, discard: () => { if (file) rmSync(file, { force: true }); } };
  };
}
