import { randomUUID } from "node:crypto";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { conversationSnapshot, directions } from "./context.mjs";
import { openOverlay, type Frame } from "./overlay.ts";
import { openRexChat } from "./rex.mjs";
import { prepareChild } from "./session.ts";

export default function (pi: ExtensionAPI) {
  const lifetime = new AbortController();
  let chat: Awaited<ReturnType<typeof openRexChat>>;
  let opening = false;
  let overlay: AbortController | undefined;
  let beforeTurn: string | null | undefined;

  function rememberLeaf(_event: unknown, ctx: ExtensionContext) {
    beforeTurn = ctx.sessionManager.getLeafId();
  }
  // Capture the last coherent branch before Pi starts adding messages and
  // tool calls. Keep it fresh for a /btw during pre-turn compaction, too.
  pi.on("session_start", rememberLeaf);
  pi.on("before_agent_start", rememberLeaf);
  pi.on("agent_settled", rememberLeaf);
  pi.on("session_shutdown", () => {
    lifetime.abort();
    overlay?.abort();
  });

  pi.registerCommand("btw", {
    description: "Open or focus a side chat without interrupting this conversation",
    async handler(args, ctx) {
      if (ctx.mode !== "tui") throw new Error("/btw needs Pi's terminal UI.");
      const question = args.trim();
      if (question.length > 1000) {
        ctx.ui.notify("Keep the inline question to 1,000 characters, or type it in the side chat.", "info");
        return;
      }
      if (opening || overlay) {
        ctx.ui.notify(opening ? "The side chat is opening." : "Close the current By the way overlay first.", "info");
        return;
      }

      const { signal } = lifetime;
      const conversation = question ? conversationSnapshot(ctx.sessionManager.buildContextEntries()) : undefined;
      const prepare = prepareChild(ctx, ctx.isIdle() ? ctx.sessionManager.getLeafId() : beforeTurn);
      opening = true;
      try {
        if (chat) {
          const result = await chat.focus(question);
          if (signal.aborted) return;
          if (result !== "gone") {
            if (result === "draft-unavailable") ctx.ui.notify("Could not stage the question. Type it in the side chat.", "warning");
            return;
          }
          chat.dispose();
        }
        chat = await openRexChat({
          blockId: process.env.REX_BLOCK, cwd: ctx.cwd, signal, question, prepare,
          exec: (argv) => pi.exec("rex", argv, { timeout: 2500, maxBuffer: 128 * 1024 }),
        });
        if (chat || signal.aborted) return;
      } catch {
        if (!signal.aborted) ctx.ui.notify("Could not open or focus the By the way pane.", "warning");
        return;
      } finally {
        opening = false;
      }
      if (!question) {
        ctx.ui.notify("No interactive Rex side chat available. Use /btw <question> for a one-shot answer.", "info");
        return;
      }
      const model = ctx.model;
      if (!model) {
        ctx.ui.notify("Choose a model before using /btw.", "warning");
        return;
      }

      // Outside Rex, preserve the tool-free one-shot overlay and its own cancellation.
      const stop = overlay = new AbortController();
      const close = () => stop.abort();
      const frame: Frame = { question, answer: "", status: "running" };
      const presenter = openOverlay(ctx, frame, close);
      stop.signal.addEventListener("abort", () => {
        if (overlay === stop) overlay = undefined;
        presenter.close();
      }, { once: true });

      async function ask() {
        const timeout = AbortSignal.timeout(45_000);
        try {
          const stream = ctx.modelRegistry.streamSimple(model!, {
            systemPrompt: directions,
            messages: [{ role: "user", content: JSON.stringify({ conversation, question }), timestamp: Date.now() }],
          }, {
            signal: AbortSignal.any([stop.signal, timeout]), maxTokens: 1000, reasoning: "minimal",
            cacheRetention: "none", sessionId: randomUUID(),
          });
          for await (const event of stream) {
            if (stop.signal.aborted) return;
            if (event.type !== "text_delta") continue;
            frame.answer = (frame.answer + event.delta).slice(0, 8000);
            presenter.update(frame);
          }
          const answer = await stream.result();
          if (!frame.answer && answer.stopReason !== "error" && answer.stopReason !== "aborted") {
            frame.answer = answer.content.filter((part) => part.type === "text").map((part) => part.text).join("").slice(0, 8000);
          }
          frame.status = timeout.aborted ? "The side request timed out."
            : answer.stopReason === "error" || answer.stopReason === "aborted" ? "The model could not answer the side question."
            : frame.answer.trim() ? "done" : "The model returned no text.";
        } catch {
          frame.status = timeout.aborted ? "The side request timed out." : "The model could not answer the side question.";
        }
        if (!stop.signal.aborted) presenter.update(frame);
      }
      void ask().catch(close);
    },
  });
}
