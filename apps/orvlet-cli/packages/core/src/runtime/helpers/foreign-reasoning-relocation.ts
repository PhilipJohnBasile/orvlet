import type { ModelInputMessage, ModelMessageContentBlock } from "@orvlet/contracts";

/**
 * Live provider-request form of `relocateDemotedReasoning`
 * (`packages/shared/src/dec2026-audit-hardening.ts`, row 3454): when a conversation switches
 * providers mid-thread, foreign-provider `reasoning` blocks must not reach the new provider
 * (Anthropic `reasoning_extraction` refusals). Drops those blocks and marks the omission with a
 * `[Prior reasoning from <provider> omitted for provider compatibility]` text prefix.
 *
 * Pure and request-time only: stored history is never rewritten. Same-provider and provider-less
 * messages, string content, and non-assistant messages pass through by reference. A blank or
 * missing target provider leaves every message untouched.
 */
export function relocateForeignReasoningInProviderMessages(
  messages: readonly ModelInputMessage[],
  targetProviderId: string | undefined,
): ModelInputMessage[] {
  const normalizedTarget = targetProviderId?.trim().toLowerCase() ?? "";
  if (normalizedTarget.length === 0) return [...messages];

  return messages.map((message) => {
    if (message.role !== "assistant" || !Array.isArray(message.content)) return message;
    const sourceProvider = message.providerId?.trim().toLowerCase() ?? "";
    if (sourceProvider.length === 0 || sourceProvider === normalizedTarget) return message;
    if (!message.content.some((block) => block.type === "reasoning")) return message;

    const prefix = `[Prior reasoning from ${sourceProvider} omitted for provider compatibility]`;
    const remaining = message.content.filter((block) => block.type !== "reasoning");
    const firstTextIndex = remaining.findIndex((block) => block.type === "text");
    const firstText = firstTextIndex >= 0 ? remaining[firstTextIndex] : undefined;
    let content: ModelMessageContentBlock[];
    if (firstText?.type !== "text") {
      content = [{ type: "text", text: prefix }, ...remaining];
    } else {
      content = [
        ...remaining.slice(0, firstTextIndex),
        { ...firstText, text: `${prefix}\n${firstText.text}` },
        ...remaining.slice(firstTextIndex + 1),
      ];
    }
    return { ...message, content };
  });
}
