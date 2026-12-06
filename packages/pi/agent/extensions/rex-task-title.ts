import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

export default function (pi: ExtensionAPI) {
  const pane = process.env.REX_BLOCK;
  if (!pane?.startsWith("block:")) return;
  const blockId = pane;

  let pending: AbortController | undefined;
  async function syncTitle(title: string | undefined) {
    pending?.abort();

    const name = title?.replace(/\p{Cc}/gu, " ").trim();
    if (!name) return;
    const label = Array.from(name).slice(0, 128).join("");

    const request = new AbortController();
    pending = request;
    const options = { signal: request.signal, timeout: 3000 };
    try {
      // The Pi pane may no longer be the focused pane, or even be in the same tab.
      const info = await pi.exec("rex", ["--autostart=false", "block", "inspect", "--session", blockId, "--json", "--", blockId], options);
      if (info.code !== 0 || request.signal.aborted) return;

      const { session_id, block } = JSON.parse(info.stdout) as {
        session_id?: string;
        block?: { block_id?: string; window_id?: string };
      };
      const windowId = block?.window_id;
      if (block?.block_id !== blockId || !session_id || !windowId) return;

      await pi.exec("rex", ["--autostart=false", "window", "rename", "--session", session_id, "--", windowId, label], options);
    } catch {
      // The Pi name is already saved. Rex may have disconnected or the tab may have closed.
    } finally {
      if (pending === request) pending = undefined;
    }
  }

  pi.on("session_start", (_event, ctx) => {
    if (ctx.mode === "tui") void syncTitle(pi.getSessionName());
  });
  pi.on("session_info_changed", (event, ctx) => {
    if (ctx.mode === "tui") void syncTitle(event.name);
  });
  pi.on("session_shutdown", () => pending?.abort());
}
