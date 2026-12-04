import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { matchesKey, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import { boardSelection } from "./board-view.mjs";
import type { Handoff } from "./handoffs.mjs";
import { clamp, fillScreen, fullScreen, hints, move, screenLayout, selector, singleLine, terminalText } from "./tui-parts.ts";

type CloseHook = (close?: () => void) => void;
export type HandoffView = { sent?: boolean; pages?: (number | null)[]; cursor?: string; reading?: boolean; scroll?: number };
const wrap = (note: string, width: number) => terminalText(note).split("\n").flatMap((part) => wrapTextWithAnsi(part, width));

const peer = (row: Handoff, sent = false) => {
  const [project, title] = sent ? [row.recipientProject, row.recipientTitle] : [row.senderProject, row.senderTitle];
  return project ? `${project} / ${title}` : title;
};

export function browseHandoffs(ctx: ExtensionContext, {
  page: fetchPage, markRead, onClose, canReply, view, chatTitle, fromBoard, message,
}: {
  canReply: boolean;
  page: (sent: boolean, before: number | null) => { rows: Handoff[]; older: number | null };
  markRead: (id: string) => void;
  onClose: CloseHook;
  view: HandoffView;
  chatTitle: string;
  fromBoard?: boolean;
  message?: string;
}) {
  return ctx.ui.custom<Handoff | undefined>((tui, theme, keys, done) => {
    const nav = selector(keys);
    let rows: Handoff[] = [];
    let { sent = false, pages = [null], cursor, reading = false, scroll = 0 } = view;
    let older: number | null = null;
    let pageSize = 1;
    let maxScroll = 0;
    let error: string | undefined;
    let feedback = message;
    let refreshPending = true;
    let closed = false;
    const refresh = (nextSent = sent, nextPages = pages) => {
      const index = rows.findIndex((row) => row.id === cursor);
      const next = fetchPage(nextSent, nextPages.at(-1) ?? null);
      sent = nextSent;
      pages = nextPages;
      rows = next.rows;
      older = next.older;
      if (!rows.some((row) => row.id === cursor)) reading = false;
      cursor = boardSelection(rows, cursor, index);
    };
    const tick = setInterval(() => {
      if (!reading && pages.length === 1) { refreshPending = true; tui.requestRender(); }
    }, 1500);
    tick.unref();
    const close = (reply?: Handoff) => {
      if (closed) return;
      closed = true;
      clearInterval(tick);
      Object.assign(view, { sent, pages, cursor, reading, scroll });
      onClose();
      done(reply);
    };
    onClose(close);

    return {
      render(width) {
        if (refreshPending) {
          refreshPending = false;
          try { refresh(); error = undefined; }
          catch (err) { error = singleLine(String(err)); }
        }
        const height = Math.max(1, tui.terminal.rows);
        const indent = width > 50 ? "  " : "";
        const inner = Math.max(1, width - indent.length);
        const index = rows.findIndex((row) => row.id === cursor);
        const row = rows[index];
        const header = [theme.fg("accent", `Handoffs / ${sent ? "Sent" : "Inbox"}`)];
        const footer: string[] = [];
        const back = nav.label("cancel", reading ? sent ? "Sent" : "Inbox" : fromBoard ? "Projects" : "Close");
        if (reading && row) {
          header.push(theme.fg("muted", singleLine(`${sent ? "To" : "From"}: ${peer(row, sent)}`)));
          header.push(theme.fg("muted", `${row.id.slice(0, 8)} · ${new Date(row.sentAt).toLocaleString()}${row.replyTo ? ` · reply to ${row.replyTo.slice(0, 8)}` : ""}`));
          footer.push(hints(back, !sent && canReply && nav.free("r") && "r Reply", nav.move && `${nav.move} Scroll`, nav.hint("pageDown") && `${nav.hint("pageDown")} Page`));
        } else {
          header.push(theme.fg("muted", `For this chat: ${singleLine(chatTitle)}`));
          footer.push(hints(back, nav.label("confirm", "Read"), nav.label("tab", sent ? "Inbox" : "Sent")));
          if (older !== null || pages.length > 1) {
            const newerHint = pages.length > 1 && nav.free("left");
            const olderHint = older !== null && nav.free("right");
            if (height < 8 || width < 45) header[0] = theme.fg("accent", hints(sent ? "Sent" : "Inbox",
              `Page ${pages.length} ${newerHint ? "←" : ""}${olderHint ? "→" : ""}`));
            else footer.push(hints(`Page ${pages.length}`, newerHint && "← Newer", olderHint && "→ Older"));
          }
        }
        if (feedback || error) footer.unshift(theme.fg(error ? "warning" : "text", singleLine(error ?? feedback ?? "")));
        const { top, bottom, page } = screenLayout(height, header, footer);
        pageSize = page;
        let body: string[];
        if (reading && row) {
          const lines = wrap(row.note, inner);
          maxScroll = Math.max(0, lines.length - page);
          scroll = clamp(scroll, maxScroll);
          body = lines.slice(scroll, scroll + page);
        } else {
          const start = Math.floor(Math.max(0, index) / page) * page;
          body = rows.slice(start, start + page).map((entry) => {
            const selected = cursor === entry.id;
            const badge = !sent && !entry.read ? "●" : " ";
            return theme.fg(selected ? "accent" : "text", `${selected ? "›" : " "} ${badge} ${singleLine(peer(entry, sent))} · ${singleLine(entry.note)}`);
          });
          if (!body.length) body = [sent ? "No sent handoffs." : "No incoming handoffs."];
        }
        return fillScreen(top, body, bottom.map((line) => theme.fg("dim", line)), width, page, indent);
      },
      invalidate() {},
      dispose() { close(); },
      handleInput(key) {
        if (closed) return;
        feedback = undefined;
        const action = nav.input(key);
        const index = rows.findIndex((row) => row.id === cursor);
        const row = rows[index];
        try {
          if (action === "cancel") {
            if (!reading) return close();
            reading = false;
            refreshPending = true;
          } else if (reading) {
            if (!action && matchesKey(key, "r") && row && !sent && canReply) return close(row);
            scroll = move(action, scroll, pageSize, maxScroll);
          } else if (action === "confirm" && row) {
            if (!sent && !row.read) markRead(row.id);
            reading = true;
            scroll = 0;
          } else if (action) {
            cursor = rows[move(action, index, pageSize, rows.length - 1)]?.id;
          } else if (keys.matches(key, "tui.input.tab")) refresh(!sent, [null]);
          else if (matchesKey(key, "right") && older !== null) refresh(sent, [...pages, older]);
          else if (matchesKey(key, "left") && pages.length > 1) refresh(sent, pages.slice(0, -1));
          error = undefined;
        } catch (err) { error = singleLine(String(err)); }
        tui.requestRender();
      },
    };
  }, fullScreen);
}

export function confirmHandoff(ctx: ExtensionContext, preview: { label: string; note: string; action?: string; exact?: boolean },
  signal: AbortSignal | undefined, onClose: CloseHook) {
  if (signal?.aborted) return Promise.resolve(false);
  return ctx.ui.custom<boolean>((tui, theme, keys, done) => {
    const nav = selector(keys);
    let scroll = 0;
    let maxScroll = 0;
    let pageSize = 1;
    let endVisible = false;
    let covered = 0, geometry = "", frame: { columns: number; rows: number } | undefined;
    let closed = false;
    const approveKey = nav.free("y") ? "y" : "shift+y";
    const abort = () => close(false);
    const close = (approved: boolean) => {
      if (closed) return;
      closed = true;
      signal?.removeEventListener("abort", abort);
      onClose();
      done(approved);
    };
    onClose(abort);
    signal?.addEventListener("abort", abort, { once: true });
    return {
      render(width) {
        const height = Math.max(1, tui.terminal.rows);
        const indent = width > 50 ? "  " : "";
        const inner = Math.max(1, width - indent.length);
        const { top, bottom, page } = screenLayout(height, [theme.fg("accent", "Review before sending")], [""]);
        const { columns, rows } = tui.terminal;
        const size = `${columns}:${rows}:${width}`;
        if (preview.exact && size !== geometry) { geometry = size; scroll = 0; covered = 0; }
        frame = undefined;
        const destination = wrap(`${preview.action ?? "Send handoff to"} ${preview.label}?`, inner);
        const body = [...destination, "", ...wrap(preview.note, inner)];
        pageSize = page;
        maxScroll = Math.max(0, body.length - page);
        scroll = clamp(scroll, maxScroll);
        if (preview.exact && top.length && bottom.length && width >= 16 && scroll <= covered) {
          covered = Math.max(covered, Math.min(scroll + page, body.length));
          if (covered === body.length) frame = { columns, rows };
        }
        endVisible = scroll === maxScroll && (!preview.exact || !!frame);
        if (top.length && maxScroll) top[0] += theme.fg("muted", ` · ${scroll + 1}–${scroll + page}/${body.length}`);
        if (bottom.length) bottom[0] = theme.fg("dim", hints(nav.label("cancel", "Cancel"),
          endVisible && nav.free(approveKey) && `${approveKey === "y" ? "y" : "Shift+y"} ${preview.action ? "Approve" : "Send"}`,
          !endVisible && nav.move && `${nav.move} Review`,
          !endVisible && nav.hint("pageDown") && `${nav.hint("pageDown")} Page`));
        return fillScreen(top, body.slice(scroll, scroll + page), bottom, width, page, indent);
      },
      invalidate() {},
      dispose() { close(false); },
      handleInput(key) {
        if (closed) return;
        const action = nav.input(key);
        if (action === "cancel") return close(false);
        if (!action && endVisible && nav.free(approveKey) && matchesKey(key, approveKey) &&
            (!preview.exact || (frame?.columns === tui.terminal.columns && frame.rows === tui.terminal.rows))) return close(true);
        const next = move(action, scroll, pageSize, maxScroll);
        if (next !== scroll) endVisible = false;
        scroll = next;
        tui.requestRender();
      },
    };
  }, fullScreen);
}
