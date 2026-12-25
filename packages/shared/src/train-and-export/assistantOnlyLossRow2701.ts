/**
 * Row 2701: assistant-only loss for chat fine-tuning (specs/assistant-only-loss-row2701.md).
 * Pure. Renders a chat example into a labeled token sequence and derives a per-token loss mask:
 * 1 for assistant content and the assistant end-of-turn marker, 0 for system/user/tool content
 * and for all template scaffolding (role headers). The tokens here are display tokens
 * (whitespace-delimited pieces), not model tokenizer ids; the worker applies the same
 * role/scaffold rule to real token spans.
 */

export type ChatLossRole = "system" | "user" | "assistant" | "tool";
export type ChatTokenKind = "scaffold" | "content" | "end";

export interface ChatLossMessage {
  readonly role: ChatLossRole;
  readonly content: string;
}

export interface ChatLossToken {
  readonly text: string;
  readonly role: ChatLossRole;
  readonly kind: ChatTokenKind;
  readonly messageIndex: number;
}

export interface MaskedChatToken extends ChatLossToken {
  /** 1 = contributes to the loss, 0 = masked. */
  readonly loss: 0 | 1;
}

export interface AssistantLossPreview {
  readonly tokens: readonly MaskedChatToken[];
  readonly mask: readonly (0 | 1)[];
  readonly trainedTokens: number;
  readonly maskedTokens: number;
  /** Masked tokens as text, in order, for listing in the preview. */
  readonly maskedList: readonly string[];
}

/** Renders messages with a ChatML-style template into labeled display tokens. */
export function renderChatTokens(messages: readonly ChatLossMessage[]): ChatLossToken[] {
  const tokens: ChatLossToken[] = [];
  messages.forEach((message, messageIndex) => {
    tokens.push({ text: `<|${message.role}|>`, role: message.role, kind: "scaffold", messageIndex });
    for (const piece of message.content.split(/\s+/).filter(Boolean)) {
      tokens.push({ text: piece, role: message.role, kind: "content", messageIndex });
    }
    tokens.push({ text: "<|end|>", role: message.role, kind: "end", messageIndex });
  });
  return tokens;
}

/** Loss mask: 1 only for assistant content and the assistant end marker. */
export function assistantOnlyLossMask(tokens: readonly ChatLossToken[]): (0 | 1)[] {
  return tokens.map((token) => (token.role === "assistant" && token.kind !== "scaffold" ? 1 : 0));
}

/** With assistantOnlyLoss off every token trains, which is the historical behavior. */
export function buildAssistantLossPreview(messages: readonly ChatLossMessage[], assistantOnlyLoss: boolean): AssistantLossPreview {
  const base = renderChatTokens(messages);
  const mask = assistantOnlyLoss ? assistantOnlyLossMask(base) : base.map((): 1 => 1);
  const tokens = base.map((token, index) => ({ ...token, loss: mask[index]! }));
  return {
    tokens,
    mask,
    trainedTokens: mask.filter((bit) => bit === 1).length,
    maskedTokens: mask.filter((bit) => bit === 0).length,
    maskedList: tokens.filter((token) => token.loss === 0).map((token) => token.text),
  };
}
