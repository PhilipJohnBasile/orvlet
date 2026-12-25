// Stored transcript → ACP updates for `session/load` (specs/acp.md, "Sessions").
import type { SessionTranscriptMessage } from "../session-transcript.js";
import type { AcpSessionUpdate, AcpToolStatus } from "./protocol.js";
import {
  describeToolCall,
  editDiffContent,
  fence,
  PLAN_TOOL_NAMES,
  textContent,
  truncateText,
} from "./tool-presentation.js";

export function transcriptReplayUpdates(
  messages: readonly SessionTranscriptMessage[],
  workingDirectory: string,
): AcpSessionUpdate[] {
  const updates: AcpSessionUpdate[] = [];
  messages.forEach((message, index) => {
    const messageId = `replay-${index + 1}`;
    if (message.role === "user") {
      if (message.content.trim())
        updates.push({
          sessionUpdate: "user_message_chunk",
          messageId,
          content: { type: "text", text: message.content },
        });
      return;
    }
    const parts = message.parts?.length
      ? message.parts
      : [{ type: "text" as const, text: message.content }];
    for (const part of parts) {
      if (part.type === "text" && part.text.trim())
        updates.push({
          sessionUpdate: "agent_message_chunk",
          messageId,
          content: { type: "text", text: part.text },
        });
      else if (part.type === "thought" && part.text.trim())
        updates.push({
          sessionUpdate: "agent_thought_chunk",
          messageId,
          content: { type: "text", text: part.text },
        });
      else if (part.type === "tool" && !PLAN_TOOL_NAMES.has(part.toolName))
        updates.push(...toolReplay(part, workingDirectory));
    }
  });
  return updates;
}

function toolReplay(
  part: Extract<NonNullable<SessionTranscriptMessage["parts"]>[number], { type: "tool" }>,
  workingDirectory: string,
): AcpSessionUpdate[] {
  const presentation = describeToolCall(part.toolName, part.input, workingDirectory);
  const status: AcpToolStatus =
    part.status === "running" ? "in_progress" : part.status === "pending" ? "pending" : part.status;
  const diff = part.toolName === "Write" ? [] : editDiffContent(part.toolName, part.input, workingDirectory);
  const output = part.error ?? part.output ?? "";
  const content =
    diff.length > 0 && status === "completed"
      ? diff
      : output.trim()
        ? textContent(part.toolName === "Bash" ? fence(truncateText(output)) : output)
        : [];
  return [
    {
      sessionUpdate: "tool_call",
      toolCallId: part.toolCallId,
      name: part.toolName,
      title: part.title?.trim() || presentation.title,
      kind: presentation.kind,
      status,
      content,
      locations: presentation.locations,
      rawInput: part.input,
    },
  ];
}
