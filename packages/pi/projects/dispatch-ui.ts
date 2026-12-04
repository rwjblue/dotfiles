import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { matchesKey, truncateToWidth, visibleWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import { clamp, hints, move, selector } from "./tui-parts.ts";

const modal = { anchor: "center", width: 76, maxHeight: "100%" } as const;

export type DispatchPreview = Readonly<{
  project: string; task: string; title: string; cwd: string;
  briefs: readonly Readonly<{ title: string; brief: string }>[];
  authorization?: Readonly<{ mode: "reviewed" | "full"; tools: readonly string[]; instructions?: string }>;
}>;

// Render literal text, never terminal escapes or Markdown from a worker brief.
const escapeControls = (text: string) => text.replace(/[\p{Cc}\p{Cf}]/gu, (c) => `\\u{${c.codePointAt(0)!.toString(16)}}`);
const literal = (text: string) => escapeControls(JSON.stringify(text));
const graphemes = new Intl.Segmenter(undefined, { granularity: "grapheme" });
function wrapLiteral(text: string, width: number) {
  const rows = [];
  let row = "", used = 0;
  for (const { segment } of graphemes.segment(text)) {
    const columns = visibleWidth(segment);
    if (used && used + columns > width) { rows.push(row); row = ""; used = 0; }
    row += segment;
    used += columns;
  }
  rows.push(row);
  return rows;
}

export function confirmDispatch(ctx: ExtensionContext, preview: DispatchPreview, signal: AbortSignal | undefined,
  onClose: (close?: () => void) => void) {
  if (!ctx.hasUI || signal?.aborted) return Promise.resolve(false);
  const title = `Launch ${preview.briefs.length} writable worker${preview.briefs.length === 1 ? "" : "s"}?`;
  const task = escapeControls(`Task: ${preview.project} / ${preview.title} (${preview.task})`);
  const checkout = `Checkout: ${literal(preview.cwd)}`;
  const workers = preview.briefs.map(({ title, brief }, i) => ({ label: escapeControls(`${i + 1}. ${title}`), brief }));
  const grant = preview.authorization;
  const mode = grant?.mode === "full" ? "Full access: no further tool approvals for this assignment."
    : grant ? "Coordinator-reviewed: a background model may approve exact tool calls." : "";
  const tools = grant ? `Tools: read, ${grant.tools.join(", ")}` : "";
  const detail = [...(grant ? [mode, tools, "", ...(grant.instructions ? ["Review instructions", ...grant.instructions.split("\n").map(literal), ""] : [])] : []),
    ...workers.flatMap(({ label, brief }) => [label, ...brief.split("\n").map(literal), ""])];
  return ctx.ui.custom<boolean>((tui, theme, keys, done) => {
    const nav = selector(keys);
    const approveKey = nav.free("y") ? "y" : "shift+y";
    const inspectKey = nav.free("i") ? "i" : "shift+i";
    const approve = nav.free(approveKey) ? `${approveKey === "y" ? "y" : "Shift+y"} Approve launch` : "";
    const inspect = nav.free(inspectKey) ? `${inspectKey === "i" ? "i" : "Shift+i"} Inspect exact briefs` : "";
    const exitKeys = [nav.hint("confirm"), nav.hint("cancel")].filter(Boolean).join("/");
    const cancelLabel = exitKeys ? `${exitKeys} Cancel` : "";
    const back = exitKeys ? `${exitKeys} Back` : "";
    const pages = [nav.hint("pageUp"), nav.hint("pageDown")].filter(Boolean).join("/");
    let closed = false, reading = false;
    let approvalFrame: { columns: number; rows: number } | undefined;
    let scroll = 0, page = 1, maxScroll = 0;
    let detailWidth = 0, wrapped: string[] = [];
    let reviewSize = "", covered = 0, complete = false;
    const cancel = () => close(false);
    function close(approved: boolean) {
      if (closed) return;
      closed = true;
      signal?.removeEventListener("abort", cancel);
      onClose();
      done(approved);
    }
    signal?.addEventListener("abort", cancel, { once: true });
    onClose(cancel);
    if (signal?.aborted) cancel();
    return {
      render(width) {
        approvalFrame = undefined;
        const { columns, rows } = tui.terminal;
        const geometry = `${columns}:${rows}:${width}`;
        if (geometry !== reviewSize) {
          reviewSize = geometry; covered = 0; complete = false;
          if (grant) scroll = 0;
        }
        if (width < 4 || rows < 3) return [theme.fg("warning", truncateToWidth("Resize pane", width, ""))];

        // Budget the frame before wrapping or reserving rows for scroll controls.
        const padding = width >= 24 ? " " : "";
        const inner = width - 2 - padding.length * 2;
        const height = rows - 2;
        const wrap = (text: string) => wrapTextWithAnsi(text, inner);
        const controls = (...labels: string[]) => {
          const joined = hints(...labels);
          return visibleWidth(joined) <= inner ? [joined] : labels.filter(Boolean).flatMap(wrap);
        };
        const border = (text: string) => theme.fg("accent", text);
        const rule = "─".repeat(width - 2);
        const frame = (body: string[]) => [border(`╭${rule}╮`), ...body.slice(0, height).map((row) =>
          border("│") + padding + truncateToWidth(row, inner, "…", true) + padding + border("│")), border(`╰${rule}╯`)];
        const muted = (row: string) => theme.fg("muted", row);
        const warn = (row: string) => theme.fg("warning", row);

        if (reading) {
          const heading = "Exact briefs";
          if (inner < heading.length || height < 3) return frame([...wrap("Enlarge pane to inspect").map(warn), ...wrap(back).map(muted)]);
          if (detailWidth !== inner) { detailWidth = inner; wrapped = detail.flatMap((s) => wrapLiteral(s, inner)); }
          // Keep a little of the underlying screen visible without crowding out short panes.
          const detailHeight = Math.min(height, Math.max(8, height - 2));
          const keys = controls(back, hints(nav.move, pages));
          const footer = keys.length <= detailHeight - 2 ? keys : [back];
          page = detailHeight - 1 - footer.length;
          maxScroll = Math.max(0, wrapped.length - page);
          scroll = clamp(scroll, maxScroll);
          if (scroll <= covered) covered = Math.max(covered, Math.min(scroll + page, wrapped.length));
          complete = covered === wrapped.length;
          const position = `${heading} · ${scroll + 1}/${wrapped.length}`;
          return frame([border(visibleWidth(position) <= inner ? position : heading),
            ...wrapped.slice(scroll, scroll + page), ...footer.map(muted)]);
        }
        const body = [
          ...wrap(title).map(border),
          ...wrap("Warning: normal Pi tools, unsandboxed access.").map(warn),
          ...(grant ? [...wrap(mode).map(warn), ...wrap(tools)] : []),
          ...wrap(task), ...wrapLiteral(checkout, inner), ...workers.flatMap(({ label }) => wrap(label)),
          ...wrap(cancelLabel ? `${cancelLabel} (default)` : "").map(muted),
          ...controls(inspect, grant && !complete ? "Inspect all pages before approving" : approve).map(muted),
        ];
        if (approve && inspect && inner >= 20 && body.length <= height && body.every((row) => visibleWidth(row) <= inner)) {
          if (!grant || complete) approvalFrame = { columns, rows };
          return frame(body);
        }
        const warning = approve && inspect ? "Enlarge pane to approve" : "Approval keys unavailable";
        return frame([...wrap(warning).map(warn), ...controls(cancelLabel, inspect).map(muted)]);
      },
      invalidate() { approvalFrame = undefined; },
      dispose: cancel,
      handleInput(key) {
        if (closed) return;
        const action = nav.input(key);
        if (reading) {
          if (action === "cancel" || action === "confirm" || (!action && inspect && matchesKey(key, inspectKey))) reading = false;
          else scroll = move(action, scroll, page, maxScroll);
        } else {
          if (action === "cancel" || action === "confirm") return cancel();
          // A resize or return from inspection can precede the next paint.
          if (!action && approvalFrame && approvalFrame.columns === tui.terminal.columns
              && approvalFrame.rows === tui.terminal.rows && matchesKey(key, approveKey)) return close(true);
          if (!action && inspect && matchesKey(key, inspectKey)) { reading = true; scroll = 0; approvalFrame = undefined; }
        }
        tui.requestRender();
      },
    };
  }, { overlay: true, overlayOptions: modal, blocked: { kind: "permission", message: title } });
}
