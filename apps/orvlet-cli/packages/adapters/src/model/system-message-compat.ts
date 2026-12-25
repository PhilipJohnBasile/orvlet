import {
  modelMessageContentToText,
  type ModelInputMessage,
} from "@orvlet/contracts";

export function normalizeOpenAiCompatibleSystemMessages(
  messages: readonly ModelInputMessage[],
): ModelInputMessage[] {
  let leadingSystemCount = 0;
  while (messages[leadingSystemCount]?.role === "system") {
    leadingSystemCount += 1;
  }

  if (leadingSystemCount <= 1) {
    return [...messages];
  }

  const leadingSystemMessages = messages.slice(0, leadingSystemCount);
  const lastLeadingSystem = leadingSystemMessages.at(-1);

  // Part of the legacy OpenAI-compatible chat template: accepts only a single leading system message.
  // The point of Anthropic cache boundaries is to retain multiple sections, so only in the compatibility protocol are the linear boundaries merged in the original order.
  // Orvlet by design: each follow-up block includes its own left boundary; the adapter does not guess or fill in any emptiness.
  return [
    {
      role: "system",
      content: leadingSystemMessages
        .map((message) => modelMessageContentToText(message.content))
        .join(""),
      ...(lastLeadingSystem?.cacheControl
        ? { cacheControl: { ...lastLeadingSystem.cacheControl } }
        : {}),
    },
    ...messages.slice(leadingSystemCount),
  ];
}
