import { homedir } from "node:os";
import { basename, isAbsolute, relative, sep } from "node:path";
import { getSelectListTheme, getSettingsListTheme, initTheme } from "@earendil-works/pi-coding-agent";
import { Editor, KeybindingsManager, matchesKey, ProcessTerminal, setKeybindings, truncateToWidth,
  TuiMainScreen, TUI_KEYBINDINGS, visibleWidth } from "@earendil-works/pi-tui";
import { COMMAND_KEYS, createCommands, modelName } from "./commands.mjs";
import { clean, createTranscript } from "./transcript.mjs";

// Approval text must not use word wrapping that drops spaces at line breaks.
const segmenter = new Intl.Segmenter();
function exactRows(lines, width) {
  return lines.join("\n").split("\n").flatMap(line => {
    const rows = [];
    let row = "", used = 0;
    for (const { segment } of segmenter.segment(line)) {
      const size = visibleWidth(segment);
      if (used + size > width) { rows.push(row); row = ""; used = 0; }
      row += segment;
      used += size;
    }
    return [...rows, row];
  });
}

const oneLine = value => clean(value).replaceAll("\n", " ");
const isApproval = review => review?.id !== undefined;
const sameApproval = (a, b) => isApproval(a) && a.id === b?.id && a.key === b.key;
function displayCwd(cwd) {
  const home = homedir();
  if (!home) return cwd;
  const path = relative(home, cwd);
  if (path === ".." || path.startsWith(`..${sep}`) || isAbsolute(path)) return cwd;
  return path ? `~${sep}${path}` : "~";
}

// Foreground UI only. The adapter owns persisted history, execution and authorization.
export function runDurableChat({ title, cwd, access, model, read, submit, close }, { theme = "dark" } = {}) {
  if (!process.stdin.isTTY) throw new Error("Run the Durable chat in a terminal.");
  initTheme(theme);
  const selectList = getSelectListTheme();
  const { selectedText: accent, description: muted } = selectList;
  const { description: dim } = getSettingsListTheme();
  const pwd = oneLine(displayCwd(cwd));
  function metadata(width) {
    const current = view?.controls?.model ?? model;
    if (!current) return dim(truncateToWidth(pwd, width));
    const modelText = oneLine(`${modelName(current)}${current.thinkingLevel ? ` · thinking ${current.thinkingLevel}` : ""}`);
    const right = truncateToWidth(modelText, width);
    const space = width - visibleWidth(right);
    const left = space > 2 ? truncateToWidth(pwd, space - 2) : "";
    return dim(left) + " ".repeat(space - visibleWidth(left)) + muted(right);
  }
  const keys = new KeybindingsManager({ ...TUI_KEYBINDINGS, ...COMMAND_KEYS,
    "app.tools.expand": { defaultKeys: "ctrl+o", description: "Toggle tool output" },
  });
  setKeybindings(keys);
  const terminal = new ProcessTerminal();
  const tui = new TuiMainScreen(terminal);
  const editor = new Editor(tui, { borderColor: muted, selectList }, { paddingX: 1 });
  const transcript = createTranscript(tui, cwd, editor);
  let cursor = 0, view, status = "Connecting…", scroll = 0, review, dismissed, connected = false, closed = false;
  let lastProgramStatus, reading, sending = false;
  const commands = createCommands({ cwd, access, editor, keys, theme: selectList,
    controls: () => connected ? view.controls : undefined,
    apply(snapshot, action, draft) {
      if (!connected || sending) { status = "Another action is in flight."; return; }
      if (draft !== undefined) { editor.setText(""); scroll = 0; }
      status = action.type === "compact" ? "Requesting compaction…" : "Sending…";
      void act(() => snapshot.submit(action), draft);
    },
    perform: action => { if (!sending) void act(action); },
    status: value => { status = value; }, lastAnswer: transcript.lastAnswer, quit,
  });
  function repaint() { if (!closed) tui.requestRender(); }
  function resetReviewLayout() { if (review) review.layout = undefined; }
  const signals = ["SIGHUP", "SIGINT", "SIGTERM"];
  function quit() {
    if (closed) return;
    closed = true;
    clearInterval(watch);
    for (const signal of signals) process.off(signal, quit);
    process.off("SIGWINCH", resetReviewLayout);
    terminal.setProgramStatus({ state: "clear" });
    tui.stop();
    close?.();
  }
  async function act(action, draft) {
    sending = true;
    try {
      const next = await action();
      if (typeof next === "string") status = next;
      else if (next && !closed && !review) { commands.cancel(); review = { ...next }; }
    } catch (err) {
      status = err.message;
      if (draft !== undefined && !editor.getText()) editor.setText(draft);
    } finally {
      // A read already in flight may predate this action. Refresh even after a rejection.
      await reading;
      await refresh();
      sending = false;
      repaint();
    }
  }
  function closeReview() {
    const choice = review;
    if (isApproval(choice)) dismissed = { id: choice.id, key: choice.key };
    review = undefined;
    return choice;
  }
  function handleReview(key) {
    if (matchesKey(key, "escape") || matchesKey(key, "ctrl+c")) {
      closeReview();
      status = "Review closed. Nothing sent.";
      return;
    }
    const frame = review.layout;
    if (!connected || sending || !frame?.shown || frame.width !== terminal.columns || frame.height !== terminal.rows) return;
    if (matchesKey(key, "pageUp") || matchesKey(key, "pageDown")) {
      frame.scroll = Math.max(0, frame.start + frame.page * (matchesKey(key, "pageUp") ? -1 : 1));
      frame.shown = false;
      return;
    }
    const yes = matchesKey(key, "y"), no = matchesKey(key, "n");
    if (!frame.complete || !(yes || (no && review.deny))) return;
    const choice = closeReview();
    status = "Sending…";
    void act(() => choice.submit(yes));
  }
  function renderReview(width, height, page) {
    const line = (style, value) => style(truncateToWidth(value, width));
    if (width < 24 || page < 1) {
      resetReviewLayout();
      return [line(accent, "Resize · Esc closes review")];
    }
    if (review.layout?.width !== width || review.layout?.height !== height || review.layout?.page !== page) {
      // Adapter review lines must already escape invisible characters without losing information.
      review.layout = { width, height, page, scroll: 0, reviewed: 0, rows: exactRows(review.lines.map(clean), width - 2) };
    }
    const frame = review.layout;
    const { rows } = frame;
    const start = Math.min(frame.scroll, Math.max(0, rows.length - page));
    const end = Math.min(rows.length, start + page);
    if (start <= frame.reviewed) frame.reviewed = Math.max(frame.reviewed, end);
    const complete = end === rows.length && frame.reviewed === end;
    Object.assign(frame, { start, complete, shown: true });
    const confirm = review.deny ? "y approve · n deny" : `y ${review.confirm ?? "confirm"}`;
    return [line(accent, `${clean(review.title)} · ${start + 1}–${end}/${rows.length}`),
      ...rows.slice(start, end).map(row => `${muted("│ ")}${row}`),
      line(accent, `${complete ? confirm : "PgDn review"} · Esc close`)];
  }

  const root = {
    focused: false,
    invalidate() { editor.invalidate(); transcript.invalidate(); },
    handleInput(key) {
      if (matchesKey(key, "ctrl+d") && (review || (!commands.active && !editor.getText()))) { quit(); return; }
      if (review) handleReview(key);
      else if (commands.input(key)) { repaint(); return; }
      else if (keys.matches(key, "app.tools.expand")) status = `Tool output ${transcript.toggleTools() ? "expanded" : "collapsed"}.`;
      else if (!editor.isShowingAutocomplete() && matchesKey(key, "pageUp")) scroll += 12;
      else if (!editor.isShowingAutocomplete() && matchesKey(key, "pageDown")) scroll = Math.max(0, scroll - 12);
      else if (matchesKey(key, "ctrl+c")) editor.setText("");
      else editor.handleInput(key);
      repaint();
    },
    render(width) {
      const height = terminal.rows;
      const line = (style, value) => style(truncateToWidth(oneLine(value), width));
      if (height < 6 || width < 3) { resetReviewLayout(); commands.cancel(); return [line(accent, "Resize · Ctrl+D detach")]; }
      const rows = transcript.render(width);
      const top = [line(accent, access ? `${title} · ${access}` : title)];
      const footer = [metadata(width), line(dim, view?.controls ? "/help · Ctrl+O tools · Ctrl+D detach" :
        "Ctrl+O tools · PgUp/PgDn scroll · Ctrl+D detach (empty editor)")];
      const waiting = connected && view.program.state === "blocked";
      const info = [line(waiting ? accent : muted, connected ? view.label : "Disconnected; reconnect only reads history."), line(muted, status)];
      let bottom;
      if (review) {
        // Pin the exact review above the key hints, leaving a few transcript lines visible.
        const available = height - top.length - info.length - footer.length - 2; // Review title and confirmation.
        bottom = renderReview(width, height, available - Math.min(3, Math.max(0, available - 1)));
      } else if (commands.active) {
        bottom = commands.render(width, height - top.length - info.length - footer.length, root.focused);
      } else {
        editor.focused = root.focused;
        bottom = editor.render(width);
        if (view?.notice && height > top.length + info.length + bottom.length + footer.length + 2) info.push(line(muted, view.notice));
      }
      const room = Math.max(0, height - top.length - info.length - bottom.length - footer.length);
      scroll = Math.min(scroll, Math.max(0, rows.length - room));
      const end = rows.length - scroll;
      return [...top, ...rows.slice(Math.max(0, end - room), end), ...info, ...bottom, ...footer].slice(-height);
    },
  };
  editor.onSubmit = value => {
    if (!value || closed) return;
    if (value === "/detach") { quit(); return; }
    if (!connected || sending) {
      editor.setText(value);
      status = connected ? "A command is in flight." : "Reconnect before issuing commands.";
      repaint();
      return;
    }
    if (commands.submit(value)) { repaint(); return; }
    scroll = 0;
    void act(() => submit(value));
  };

  function refresh() {
    if (!closed) return reading ??= poll().finally(() => { reading = undefined; });
  }
  async function poll() {
    try {
      view = await read(cursor);
      if (closed) return;
      for (const message of view.messages) transcript.append(message);
      cursor = view.cursor;
      transcript.update(view);
      if (!connected) status = "Connected · read-only catch-up";
      connected = true;
      if (isApproval(review) && !sameApproval(review, view.approval)) {
        // Discard the old layout without dismissing its replacement.
        review = undefined;
        status = "Approval changed or expired; nothing sent.";
      }
      if (!isApproval(review) && view.approval && !sameApproval(dismissed, view.approval)) {
        commands.cancel();
        review = { ...view.approval, layout: undefined };
      }
    } catch { connected = false; commands.cancel(); resetReviewLayout(); }
    finally {
      if (!closed) {
        const next = connected ? view.program : { state: "error", message: "Disconnected" };
        const signature = JSON.stringify(next);
        if (signature !== lastProgramStatus) {
          lastProgramStatus = signature;
          terminal.setProgramStatus({ app: "pi-durable", ...next });
        }
      }
      repaint();
    }
  }
  const watch = setInterval(() => void refresh(), 180);
  for (const signal of signals) process.once(signal, quit);
  process.on("SIGWINCH", resetReviewLayout);
  tui.addChild(root);
  tui.setFocus(root);
  tui.start();
  terminal.setTitle(oneLine(`Pi Durable - ${title} - ${basename(cwd) || cwd}`));
  void refresh();
  return quit;
}
