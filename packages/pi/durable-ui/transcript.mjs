import { AssistantMessageComponent, createReadToolDefinition, ToolExecutionComponent, UserMessageComponent } from "@earendil-works/pi-coding-agent";
import { Container } from "@earendil-works/pi-tui";

// Only render text; never pass model/tool output through as terminal escapes.
export const clean = value => String(value ?? "").replace(/[\p{Cc}\p{Cf}]/gu, char =>
  char === "\n" ? "\n" : char === "\t" ? "    " : "�");
const parts = content => typeof content === "string" ? [{ type: "text", text: clean(content) }] :
  (content ?? []).flatMap(part => part.type === "text" ? [{ type: "text", text: clean(part.text) }] : []);
const assistant = message => ({ ...message, errorMessage: clean(message.errorMessage), content: message.content.flatMap(part => {
  if (part.type === "thinking") return [{ type: "thinking", thinking: clean(part.thinking) }];
  if (part.type === "toolCall") return [part]; // AssistantMessageComponent does not render arguments.
  return parts([part]);
}) });
const safeArgs = value => typeof value === "string" ? clean(value) : Array.isArray(value) ? value.map(safeArgs) :
  value && typeof value === "object" ? Object.fromEntries(Object.entries(value).map(([k, v]) => [clean(k), safeArgs(v)])) : value;

export function createTranscript(tui, cwd, editor) {
  const rows = new Container(), partial = new AssistantMessageComponent();
  const tools = new Map();
  // Use Pi's path colors and syntax highlighting for read. Never retain or invoke the tool's execute function.
  const { renderCall, renderResult } = createReadToolDefinition(cwd);
  const readRenderers = { renderCall, renderResult };
  let expanded = false, lastPartial = "", lastAnswer = "";
  function newTool(id, name, args) {
    const renderers = name === "read" ? readRenderers : {}; // Other tools use Pi's compact generic card.
    const component = new ToolExecutionComponent(clean(name), id, safeArgs(args), { showImages: false }, renderers, tui, cwd);
    component.setArgsComplete();
    component.setExpanded(expanded);
    tools.set(id, { component });
    rows.addChild(component);
    return tools.get(id);
  }
  return {
    append(message) {
      if (message.role === "user") {
        const text = parts(message.content).map(part => part.text).join("\n");
        rows.addChild(new UserMessageComponent(text));
        editor.addToHistory(text);
      } else if (message.role === "assistant") {
        if (message.stopReason === "stop") {
          const answer = parts(message.content).map(part => part.text).join("\n");
          if (answer.trim()) lastAnswer = answer;
        }
        rows.addChild(new AssistantMessageComponent(assistant(message)));
        for (const call of message.content.filter(part => part.type === "toolCall")) newTool(call.id, call.name, call.arguments);
      } else if (message.role === "toolResult") {
        const row = tools.get(message.toolCallId) ?? newTool(message.toolCallId, message.toolName);
        row.component.updateResult({ content: parts(message.content), isError: message.isError });
        row.done = true;
      }
    },
    update(view) {
      const next = JSON.stringify(view.partial);
      if (next !== lastPartial) {
        lastPartial = next;
        partial.updateContent(view.partial ? assistant(view.partial) : { content: [] }, Boolean(view.partial));
      }
      for (const { callId, status, output } of view.tools) {
        const row = tools.get(callId);
        if (!row || row.done || status !== "running" || row.output === output) continue;
        row.output = output;
        row.component.updateResult({ content: parts(output), isError: false }, true);
      }
    },
    lastAnswer: () => lastAnswer,
    toggleTools() {
      expanded = !expanded;
      for (const { component } of tools.values()) component.setExpanded(expanded);
      return expanded;
    },
    invalidate() { rows.invalidate(); partial.invalidate(); },
    render(width) { return [...rows.render(width), ...partial.render(width)]; },
  };
}
