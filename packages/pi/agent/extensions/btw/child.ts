import { createConnection, type Socket } from "node:net";
import { createInterface } from "node:readline";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

export default function (pi: ExtensionAPI) {
  let socket: Socket | undefined;
  pi.registerFlag("btw-socket", { type: "string", description: "Private /btw composer socket" });

  pi.on("session_start", (_event, ctx) => {
    const path = pi.getFlag("btw-socket");
    if (ctx.mode !== "tui" || typeof path !== "string") return;
    ctx.ui.setStatus("btw", "By the way · read-only tools");
    const connection = socket = createConnection(path);
    connection.unref();
    connection.on("error", () => connection.destroy());
    const lines = createInterface({ input: connection, crlfDelay: Infinity });
    lines.on("line", (line) => {
      let msg;
      try { msg = JSON.parse(line); } catch { return; }
      if (typeof msg?.text !== "string" || msg.text.length > 1000) return;
      if (msg.kind !== "prompt" && msg.kind !== "draft") return;
      const draft = ctx.ui.getEditorText();
      if (msg.kind === "prompt" && ctx.isIdle() && !draft) {
        // Literal message: never dispatch commands, prompt templates, @file or shell input.
        pi.sendUserMessage(msg.text, { expandPromptTemplates: false });
      } else {
        ctx.ui.setEditorText(draft ? draft + "\n\n" + msg.text : msg.text);
      }
    });
  });

  pi.on("session_shutdown", (event) => {
    if (event.reason === "quit") socket?.end("q");
    else socket?.destroy();
    socket = undefined;
  });
}
