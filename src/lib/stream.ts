import type { ChatMessage, StreamEvent, ToolCallBlock } from "../../shared/types.js";

/** Fold one streamed event into the in-flight assistant message. Pure. */
export function applyStreamEvent(msg: ChatMessage, ev: StreamEvent): ChatMessage {
  switch (ev.type) {
    case "snapshot":
      return { ...msg, ...ev.message, id: msg.id };
    case "thinking_delta":
      return { ...msg, thinking: (msg.thinking ?? "") + ev.delta };
    case "text_delta":
      return { ...msg, text: msg.text + ev.delta };
    case "tool_start": {
      const tools = msg.tools ?? [];
      if (tools.some((t) => t.id === ev.id)) return msg;
      const block: ToolCallBlock = {
        id: ev.id,
        name: ev.name,
        inputJson: "",
        status: "running",
        parentToolUseId: ev.parentToolUseId ?? null,
        contentOffset: ev.contentOffset,
        ...(ev.startedAt ? { startedAt: ev.startedAt } : {}),
      };
      return { ...msg, tools: [...tools, block] };
    }
    case "tool_input_delta":
      return patchTool(msg, ev.id, (t) => ({ ...t, inputJson: t.inputJson + ev.partialJson }));
    case "tool_use_complete": {
      const exists = (msg.tools ?? []).some((t) => t.id === ev.id);
      if (!exists) {
        return {
          ...msg,
          tools: [
            ...(msg.tools ?? []),
            {
              id: ev.id,
              name: ev.name,
              input: ev.input,
              inputJson: JSON.stringify(ev.input, null, 2),
              status: "running",
              parentToolUseId: ev.parentToolUseId ?? null,
              contentOffset: ev.contentOffset,
            },
          ],
        };
      }
      return patchTool(msg, ev.id, (t) => ({
        ...t,
        input: ev.input,
        inputJson: JSON.stringify(ev.input, null, 2),
      }));
    }
    case "tool_progress":
      return patchTool(msg, ev.id, (t) => (t.status === "running" ? { ...t, progress: ev.output } : t));
    case "tool_result":
      return patchTool(msg, ev.id, (t) => ({
        ...t,
        result: ev.output,
        isError: ev.isError,
        status: ev.isError ? "error" : "done",
        progress: undefined,
        ...(ev.endedAt ? { endedAt: ev.endedAt } : {}),
      }));
    case "run_end":
      return {
        ...msg,
        usage: ev.usage ?? msg.usage,
        error: ev.error,
        aborted: ev.aborted,
        tools: (msg.tools ?? []).map((t) =>
          t.status === "running" ? { ...t, status: ev.aborted ? "error" : "done" } : t,
        ),
      };
    default:
      return msg;
  }
}

function patchTool(
  msg: ChatMessage,
  id: string,
  fn: (t: ToolCallBlock) => ToolCallBlock,
): ChatMessage {
  return { ...msg, tools: (msg.tools ?? []).map((t) => (t.id === id ? fn(t) : t)) };
}

/** Best-effort parse of a partial JSON tool input while it streams. */
export function parseToolInput(t: ToolCallBlock): Record<string, unknown> {
  if (t.input) return t.input;
  try {
    return JSON.parse(t.inputJson) as Record<string, unknown>;
  } catch {
    return {};
  }
}
