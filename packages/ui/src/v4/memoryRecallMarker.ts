// The "Recalled from memory" marker's reason (specs/memory-auto-recall.md, "Visible marker"): why
// the memories were chosen, from the row's per-memory reasons, never from the ranking mode. When
// the reasons differ, the runtime's summary already names each memory's reason and no suffix is
// shown.

export type MemoryRecallMatch = "keywords" | "meaning" | "keywordsAndMeaning";

const REASON_MESSAGE_ID: Readonly<Record<MemoryRecallMatch, string>> = {
  keywords: "chat.memoryRecall.byKeywords",
  meaning: "chat.memoryRecall.byMeaning",
  keywordsAndMeaning: "chat.memoryRecall.byKeywordsAndMeaning",
};

/** The message id of the one reason every recalled memory shares, or undefined when they differ. */
export function memoryRecallReasonMessageId(matchedBy: readonly MemoryRecallMatch[]): string | undefined {
  const reasons = new Set(matchedBy);
  if (reasons.size !== 1) return undefined;
  const [reason] = reasons;
  return reason ? REASON_MESSAGE_ID[reason] : undefined;
}
