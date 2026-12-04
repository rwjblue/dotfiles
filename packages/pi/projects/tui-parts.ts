import { matchesKey, stripTerminalSequences, truncateToWidth, type KeyId, type KeybindingsManager } from "@earendil-works/pi-tui";

export const fullScreen = { overlay: true, overlayOptions: { anchor: "top-left", width: "100%", maxHeight: "100%", margin: 0 } } as const;

export const terminalText = (value: string) => stripTerminalSequences(value).replace(/\r\n?/g, "\n")
  .replace(/\t/g, "  ").replace(/[\p{Cc}\p{Bidi_Control}]/gu, (c) => c === "\n" ? c : " ");
export const singleLine = (value: string) => terminalText(value).replace(/\s+/g, " ").trim();
export const clamp = (n: number, max: number) => Math.max(0, Math.min(n, max));

const actions = ["cancel", "confirm", "up", "down", "pageUp", "pageDown"] as const;
type Action = typeof actions[number];
type Movement = Exclude<Action, "confirm" | "cancel"> | "home" | "end";
const names: Partial<Record<KeyId, string>> = {
  escape: "Esc", enter: "Enter", up: "↑", down: "↓", pageUp: "PgUp", pageDown: "PgDn", tab: "Tab",
};

export function selector(keys: KeybindingsManager) {
  const hint = (action: Action | "tab") => {
    const key = keys.getKeys(action === "tab" ? "tui.input.tab" : `tui.select.${action}`)[0];
    return key && (names[key] ?? key);
  };
  return {
    input(key: string, edges = true) {
      return actions.find((action) => keys.matches(key, `tui.select.${action}`))
        ?? (edges && matchesKey(key, "home") ? "home" : edges && matchesKey(key, "end") ? "end" : undefined);
    },
    hint,
    label(action: Action | "tab", verb: string) {
      const key = hint(action);
      return key ? `${key} ${verb}` : "";
    },
    move: [hint("up"), hint("down")].filter(Boolean).join("/"),
    free: (key: KeyId) => !actions.some((action) => keys.getKeys(`tui.select.${action}`).includes(key))
      && !keys.getKeys("tui.input.tab").includes(key),
  };
}

export function move(action: Movement | Action | undefined, index: number, page: number, max: number) {
  switch (action) {
    case "up": return clamp(index - 1, max);
    case "down": return clamp(index + 1, max);
    case "pageUp": return clamp(index - page, max);
    case "pageDown": return clamp(index + page, max);
    case "home": return 0;
    case "end": return Math.max(0, max);
    default: return index;
  }
}

export const hints = (...parts: (string | false | undefined)[]) => parts.filter(Boolean).join(" · ");

// In a short pane, keep one line each for context, content and the most relevant keys.
export function screenLayout(height: number, header: string[], footer: string[]) {
  const bottom = footer.slice(0, height < 3 ? 0 : height < 8 ? 1 : Math.max(0, height - 2));
  const top = header.slice(0, Math.max(0, height - bottom.length - 1));
  return { top, bottom, page: Math.max(1, height - top.length - bottom.length) };
}

export function fillScreen(top: string[], body: string[], bottom: string[], width: number, page: number, indent = "") {
  return [...top, ...body.slice(0, page), ...Array<string>(Math.max(0, page - body.length)).fill(""), ...bottom]
    .map((line) => truncateToWidth(indent + line, width, "…", true));
}
