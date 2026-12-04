import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

export default function (pi: ExtensionAPI) {
  const blockId = process.env.REX_BLOCK;
  if (process.env.RWJBLUE_PI_REX_AUTO_TITLE !== "1" || !blockId) return;

  let pending: AbortController | undefined;
  pi.on("session_shutdown", () => pending?.abort());
  pi.on("session_info_changed", async (event, ctx) => {
    if (ctx.mode !== "tui") return;
    pending?.abort();

    const name = event.name?.replace(/\p{Cc}/gu, " ").trim();
    if (!name) return;
    const label = Array.from(name).slice(0, 128).join("");

    const request = new AbortController();
    pending = request;
    const options = { signal: request.signal, timeout: 3000 };
    try {
      // The Pi pane may no longer be the focused pane, or even be in the same tab.
      const info = await pi.exec("rex", ["--autostart=false", "block", "inspect", "--json", "--", blockId], options);
      if (info.code !== 0 || request.signal.aborted) return;

      const { session_id, block } = JSON.parse(info.stdout) as {
        session_id?: string;
        block?: { window_id?: string };
      };
      if (!session_id || !block?.window_id) return;

      await pi.exec("rex", ["--autostart=false", "window", "rename", "--session", session_id, "--", block.window_id, label], options);
    } catch {
      // The Pi name is already saved. Rex may have disconnected or the tab may have closed.
    } finally {
      if (pending === request) pending = undefined;
    }
  });
}
