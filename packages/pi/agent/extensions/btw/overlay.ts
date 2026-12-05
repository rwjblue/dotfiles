import type { ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { matchesKey, truncateToWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import { displayText } from "./context.mjs";

export interface Frame {
  question: string;
  answer: string;
  status: string;
}

export interface Presenter {
  update(frame: Frame): void;
  close(): void;
}

export function openOverlay(ctx: ExtensionCommandContext, initial: Frame, onClose: () => void): Presenter {
  let frame = initial;
  let render = () => {};
  let finish = () => {};
  void ctx.ui.custom<void>((tui, theme, keys, done) => {
    finish = () => done(undefined);
    render = () => tui.requestRender();
    let fromBottom = 0;
    return {
      render(width) {
        const question = wrapTextWithAnsi(displayText(frame.question), width);
        const body = [
          ...question,
          "",
          ...wrapTextWithAnsi(displayText(frame.answer || (frame.status === "running" ? "Thinking…" : "")), width),
          ...(frame.status === "running" || frame.status === "done" ? [] : ["", frame.status]),
        ];
        const height = Math.max(1, Math.floor(tui.terminal.rows * 0.8) - 2);
        fromBottom = Math.min(fromBottom, Math.max(0, body.length - height));
        const offset = Math.max(0, body.length - height - fromBottom);
        return [
          theme.fg("accent", "By the way"),
          ...body.slice(offset, offset + height),
          theme.fg("dim", "↑↓ scroll · Esc close"),
        ].map((line) => truncateToWidth(line, width));
      },
      handleInput(data) {
        if (keys.matches(data, "tui.select.cancel") || matchesKey(data, "ctrl+c") || data === "q") onClose();
        else if (keys.matches(data, "tui.select.up")) fromBottom++;
        else if (keys.matches(data, "tui.select.down")) fromBottom = Math.max(0, fromBottom - 1);
        else return;
        render();
      },
      invalidate() {},
    };
  }, { overlay: true, overlayOptions: { anchor: "center", width: "72%", maxHeight: "80%" } }).catch(onClose);

  return {
    update(next) { frame = next; render(); },
    close() { finish(); },
  };
}
