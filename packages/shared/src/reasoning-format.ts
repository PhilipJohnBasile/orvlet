// Reasoning summaries (specs/transcript-views.md, "Reasoning summaries"). Some providers return only
// a summary of the model's reasoning. The OpenAI Responses API is the known case: its reasoning items
// carry an `rs_…` item id in the provider metadata, and the text streamed for them is a summary while
// the full reasoning stays encrypted on the provider. Pure; shared by the agent and its tests.

export type ReasoningFormat = "summary";

const RESPONSES_REASONING_ITEM_ID = /^rs_[A-Za-z0-9_-]+$/;

/**
 * Item-id prefix the agent's Responses adapter gives a reasoning item whose text is the model's raw,
 * full reasoning (`reasoning_text`, LM Studio and similar servers) rather than an OpenAI summary.
 * Such items are never labelled as summaries, whatever their original id.
 */
export const RAW_RESPONSES_REASONING_ITEM_PREFIX = "orvlet_raw_";

/** "summary" when the provider metadata of a reasoning block marks it as a summary; otherwise undefined. */
export function reasoningFormatFromProviderMetadata(metadata: unknown): ReasoningFormat | undefined {
  if (!metadata || typeof metadata !== "object" || Array.isArray(metadata)) return undefined;
  for (const value of Object.values(metadata as Record<string, unknown>)) {
    if (!value || typeof value !== "object" || Array.isArray(value)) continue;
    const itemId = (value as Record<string, unknown>).itemId;
    if (typeof itemId !== "string" || itemId.startsWith(RAW_RESPONSES_REASONING_ITEM_PREFIX)) continue;
    if (RESPONSES_REASONING_ITEM_ID.test(itemId)) return "summary";
  }
  return undefined;
}
