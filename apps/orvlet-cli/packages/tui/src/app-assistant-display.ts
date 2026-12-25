// assistant_display_updated handling (specs/hooks.md, "Display hooks"): an AssistantDisplay hook
// rewrote or hid how an assistant message is shown. The message keeps the model's text (the
// turn_complete guard compares against it); only what the transcript draws changes.
import type React from "react";
import type { Message } from "./app-model.js";
import { stringField } from "./state.js";

export function applyAssistantDisplayUpdatedEvent(
  payload: Record<string, unknown>,
  setMessages: React.Dispatch<React.SetStateAction<Message[]>>,
): void {
  const entityId = stringField(payload, "entityId");
  if (!entityId) return;
  const hidden = payload.hidden === true;
  const text = stringField(payload, "text");
  if (!hidden && text === undefined) return;
  setMessages((current) =>
    current.map((message) =>
      message.id === entityId && message.role === "agent"
        ? { ...message, displayOverride: hidden ? { hidden: true } : { text } }
        : message,
    ),
  );
}

/** The text parts of an agent message as drawn: the override replaces them, hidden removes them. */
export function displayedAssistantParts<T extends { type: string }>(
  message: Pick<Message, "displayOverride">,
  parts: readonly T[],
  makeTextPart: (text: string) => T,
): T[] {
  const override = message.displayOverride;
  if (!override) return [...parts];
  const withoutText = parts.filter((part) => part.type !== "text");
  if (override.hidden || override.text === undefined) return withoutText;
  const firstTextIndex = parts.findIndex((part) => part.type === "text");
  const insertAt = firstTextIndex < 0 ? withoutText.length : parts.slice(0, firstTextIndex).filter((part) => part.type !== "text").length;
  return [...withoutText.slice(0, insertAt), makeTextPart(override.text), ...withoutText.slice(insertAt)];
}
