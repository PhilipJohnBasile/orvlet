// The agent's last response, for the external editor's commented context (row 1933): the text of the
// latest agent message, whether it is plain content or text parts. Thoughts and tool rows are not text.
import type { Message } from "./app-model.js";

export function lastAgentResponseText(messages: readonly Message[]): string | undefined {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index]!;
    if (message.role !== "agent") continue;
    const fromParts = (message.parts ?? [])
      .filter((part): part is Extract<NonNullable<Message["parts"]>[number], { type: "text" }> => part.type === "text")
      .map((part) => part.text)
      .join("\n\n")
      .trim();
    const text = fromParts || message.content.trim();
    if (text) return text;
  }
  return undefined;
}
