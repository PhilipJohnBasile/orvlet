// The conversation file a runner task carries (specs/cloud-runner-sessions.md, "Conversation"):
// user messages, assistant text and one line per tool call, at most 200,000 characters. It is
// model input on another machine: the reader already left out private rows, and every line here
// passes redactSecretText (tool inputs and error text included).

import type { LocalSessionConversation } from "@orvlet/bootstrap";
import { redactSecretText } from "@orvlet/shared/secret-text-redaction";

export const RUNNER_CONVERSATION_MAX_CHARS = 200_000;
const HEAD_CHARS = 20_000;

function toolLine(part: { toolName: string; input: Record<string, unknown>; status: string; error?: string }): string {
  // Redacted before shortening, so a cut never leaves half a secret behind.
  const input = redactSecretText(JSON.stringify(part.input));
  const shortInput = input.length > 200 ? `${input.slice(0, 200)}…` : input;
  const error = part.error ? `: ${redactSecretText(part.error).slice(0, 200)}` : "";
  return `- Tool ${part.toolName} ${shortInput} (${part.status}${error})`;
}

export function formatConversationForRunner(conversation: LocalSessionConversation): string {
  const lines = [
    "# Conversation moved from another computer",
    "",
    `Task: ${conversation.title || "(untitled)"} (local session ${conversation.sessionId}, folder ${conversation.directory})`,
    "",
  ];
  for (const message of conversation.messages) {
    lines.push(message.role === "user" ? "## User" : "## Assistant", "");
    if (message.content.trim()) lines.push(message.content.trim(), "");
    for (const part of message.parts ?? []) {
      if (part.type === "tool") lines.push(toolLine(part));
    }
    if (message.parts?.some((part) => part.type === "tool")) lines.push("");
  }
  const text = lines.map((line) => redactSecretText(line)).join("\n");
  if (text.length <= RUNNER_CONVERSATION_MAX_CHARS) return text;
  const tail = RUNNER_CONVERSATION_MAX_CHARS - HEAD_CHARS;
  return `${text.slice(0, HEAD_CHARS)}\n\n[… ${text.length - RUNNER_CONVERSATION_MAX_CHARS} characters of the middle of the conversation left out …]\n\n${text.slice(-tail)}`;
}
