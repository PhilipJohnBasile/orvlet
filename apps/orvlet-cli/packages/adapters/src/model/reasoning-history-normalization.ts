import type {
  ModelInputMessage,
  ModelMessageContentBlock,
  ModelReasoningContentBlock,
  ModelId,
  ModelProviderId,
} from "@orvlet/contracts";
import { getStatusCode, unwrapRetryError } from "./failure-inspection.js";
import { isBoundThinkingRejection } from "./anthropic-5x-rules.js";
import { orderedAssistantItems, type OrderedAssistantItem } from "./transform.js";

const EMPTY_ASSISTANT_CONTENT_FALLBACK = "(no content)";
const REJECTED_REASONING_FALLBACK = "[Thinking removed]";
/** Max characters of provider error message kept in signature-repair retry logs. */
const REJECTION_PROVIDER_MESSAGE_MAX_CHARS = 2000;
/** Diagnostic response header returned by Anthropic on thinking prefix mismatches. */
const THINKING_PREFIX_MISMATCH_HEADER = "anthropic-thinking-prefix-mismatch";

/**
 * Normalizes Anthropic assistant reasoning history in place without deleting or merging messages.
 *
 * Removing reasoning-only or whitespace-only assistant messages happens in core request projection
 * (`dropReasoningOnlyOrBlankAssistants`) BEFORE mid-conversation system (MCS) message placement, so
 * removing an assistant can never leave a `system` message directly preceding a `user` message.
 */
export function normalizeReasoningHistory(
  messages: ModelInputMessage[],
  targetModel?: { modelId: ModelId; providerId: ModelProviderId },
): ModelInputMessage[] {
  const compatibleHistory = removeCrossModelReasoning(messages, targetModel);
  const orderedHistory = mapMessages(compatibleHistory, applyOrderedAssistantRules);
  const withoutTrailingReasoning = removeTrailingReasoning(orderedHistory);
  return removeReasoningBeforeRepairMarker(
    repairEmptyAssistantContent(withoutTrailingReasoning),
    removeRejectedReasoning,
  );
}

/**
 * Strips historical signed/redacted reasoning strictly before the latest message stamped with
 * `signedReasoningReset: true` (either an assistant reply or a boundary message propagated across
 * pre-MCS pruning of a reasoning-only/blank reset assistant), applying the exact same rule as a
 * live signature-repair retry after structural passes so future turns and cold resumes send a
 * byte-identical prefix.
 */
function removeReasoningBeforeRepairMarker(
  messages: ModelInputMessage[],
  removeRejected: (messages: ModelInputMessage[]) => ModelInputMessage[],
): ModelInputMessage[] {
  const markerIndex = messages.findLastIndex(
    (message) => message.signedReasoningReset === true,
  );
  if (markerIndex <= 0) return messages;
  const before = messages.slice(0, markerIndex);
  const repaired = removeRejected(before);
  return repaired === before ? messages : [...repaired, ...messages.slice(markerIndex)];
}

export function removeRejectedReasoning(messages: ModelInputMessage[]): ModelInputMessage[] {
  const filtered = filterReasoningBlocks(messages, isSignedOrRedactedReasoning);
  if (filtered === messages) return messages;

  const result = filtered.slice();
  for (let index = 0; index < filtered.length; index += 1) {
    if (filtered[index] === messages[index]) continue;

    const message = filtered[index]!;
    if (message.role !== "assistant" || !Array.isArray(message.content)) continue;

    let content = message.content.filter(
      (block) => block.type !== "text" || block.text.trim().length > 0,
    );
    if (!hasToolCalls(message) && content.every((block) => block.type === "reasoning")) {
      // Check ordering against the original message before reasoning removal so an empty array is
      // not falsely treated as ordered when the original message was legacy-unnumbered.
      const original = messages[index]!;
      const ordered = orderedMessageItems(original) !== undefined;
      content = [
        ...content,
        {
          type: "text",
          text: REJECTED_REASONING_FALLBACK,
          ...(ordered ? { blockIndex: maxBlockIndex(original) + 1 } : {}),
        },
      ];
    }
    result[index] = applyOrderedAssistantRules({ ...message, content });
  }
  return result;
}

export function repairReasoningHistoryAfterSignatureRejection(
  projectedMessages: ModelInputMessage[],
  error: unknown,
): ModelInputMessage[] | undefined {
  if (!isThinkingSignatureRejection(error)) return undefined;

  // The caller passes the request messages after structural normalization has already run. Only strip
  // the rejected signatures here; rerunning structural passes could alter turn boundaries.
  const repaired = removeRejectedReasoning(projectedMessages);
  return repaired === projectedMessages ? undefined : repaired;
}

export function isThinkingSignatureRejection(error: unknown): boolean {
  const unwrapped = unwrapRetryError(error);
  if (getStatusCode(unwrapped) !== 400) return false;

  // Providers do not assign a dedicated error code to thinking-signature rejections, so match only
  // confirmed wording. Strip backticks into `plain` so gateway phrasing such as
  // "Invalid `signature` in `thinking` block" matches cleanly while keeping raw backtick checks.
  const message = errorMessage(unwrapped).toLowerCase();
  const plain = message.replaceAll("`", "");
  if (plain.includes("signature in thinking block")) return true;
  // Claude 5.x: a replayed thinking block bound to another conversation or mutated prefix
  // (specs/anthropic-5x-compatibility.md).
  if (isBoundThinkingRejection(message) || isBoundThinkingRejection(plain)) return true;
  if (
    message.includes("bound to a different conversation") ||
    message.includes("not created in this conversation")
  ) {
    return true;
  }

  const namesThinkingBlock =
    plain.includes("thinking block") ||
    message.includes("`thinking`") ||
    message.includes("redacted_thinking");
  const namesSignatureFailure =
    plain.includes("cannot be modified") || plain.includes("invalid signature");
  return namesThinkingBlock && namesSignatureFailure;
}

/** Diagnostic log fields for signature-rejection retries: truncated provider message and optional mismatch header. */
export function thinkingSignatureRejectionEvidence(
  error: unknown,
  responseHeaders: Record<string, string> | undefined,
): { providerMessage: string; thinkingPrefixMismatch?: string } {
  const prefixMismatch = Object.entries(responseHeaders ?? {}).find(
    ([name]) => name.toLowerCase() === THINKING_PREFIX_MISMATCH_HEADER,
  )?.[1];
  return {
    providerMessage: errorMessage(unwrapRetryError(error)).slice(
      0,
      REJECTION_PROVIDER_MESSAGE_MAX_CHARS,
    ),
    ...(prefixMismatch ? { thinkingPrefixMismatch: prefixMismatch } : {}),
  };
}

function removeCrossModelReasoning(
  messages: ModelInputMessage[],
  targetModel: { modelId: ModelId; providerId: ModelProviderId } | undefined,
): ModelInputMessage[] {
  if (!targetModel) return messages;

  return filterReasoningBlocks(messages, (block, message) => {
    if (!message.providerId) return false;
    // Foreign-provider reasoning (signed, redacted, or unsigned) must never replay into Anthropic.
    if (message.providerId !== targetModel.providerId) return true;
    // Same-provider signed or redacted reasoning is valid only for the exact model that produced it.
    if (!message.modelId || message.modelId === targetModel.modelId) return false;
    return isSignedOrRedactedReasoning(block);
  });
}

function filterReasoningBlocks(
  messages: ModelInputMessage[],
  shouldRemove: (block: ModelReasoningContentBlock, message: ModelInputMessage) => boolean,
): ModelInputMessage[] {
  let result: ModelInputMessage[] | undefined;

  for (let index = 0; index < messages.length; index += 1) {
    const message = messages[index]!;
    if (message.role !== "assistant" || !Array.isArray(message.content)) continue;

    const content = message.content.filter(
      (block) => block.type !== "reasoning" || !shouldRemove(block, message),
    );
    if (content.length === message.content.length) continue;

    result ??= messages.slice();
    // Only reasoning blocks are filtered here; message order and structure are preserved, and
    // structural repair happens in separate passes.
    result[index] = { ...message, content };
  }

  return result ?? messages;
}

function removeTrailingReasoning(messages: ModelInputMessage[]): ModelInputMessage[] {
  const last = messages.at(-1);
  if (last?.role !== "assistant" || !Array.isArray(last.content)) return messages;

  const items = orderedMessageItems(last);
  if (items) {
    // Strip trailing reasoning items in wire order without re-running per-block folding.
    let end = items.length;
    while (end > 0 && isReasoningItem(items[end - 1])) end -= 1;
    if (end === items.length) return messages;
    const result = messages.slice();
    result[result.length - 1] = withOrderedItems(last, items.slice(0, end));
    return result;
  }

  let end = last.content.length;
  while (end > 0 && last.content[end - 1]?.type === "reasoning") {
    end -= 1;
  }
  if (end === last.content.length) return messages;

  const result = messages.slice();
  result[result.length - 1] = {
    ...last,
    content: last.content.slice(0, end),
  };
  return result;
}

/** Returns wire-ordered assistant items (matching `transform.ts`), or `undefined` for legacy entries. */
function orderedMessageItems(message: ModelInputMessage): OrderedAssistantItem[] | undefined {
  return message.role === "assistant" && Array.isArray(message.content)
    ? orderedAssistantItems(message.content, message.toolCalls)
    : undefined;
}

/** Applies ordered Anthropic block-folding rules without merging blocks; returns original reference when unchanged. */
function applyOrderedAssistantRules(message: ModelInputMessage): ModelInputMessage {
  const items = orderedMessageItems(message);
  if (!items) return message;
  const next = foldOrderedItems(items);
  return next.length === items.length && next.every((item, index) => item === items[index])
    ? message
    : withOrderedItems(message, next);
}

/**
 * Folds items incrementally in arrival order, applying whitespace filtering and tool-use relocation
 * after each appended block so incremental live accumulation and whole-message replay produce the
 * exact same order.
 */
function foldOrderedItems(items: OrderedAssistantItem[]): OrderedAssistantItem[] {
  let result: OrderedAssistantItem[] = [];
  for (const item of items) {
    result =
      result.length === 0 ? [item] : moveToolUsesToEnd(filterWhitespaceText([...result, item]));
  }
  return result;
}

/**
 * Drops whitespace-only text blocks except when directly sandwiched between two reasoning blocks;
 * abandons the filter if removing whitespace would leave only reasoning blocks.
 */
function filterWhitespaceText(items: OrderedAssistantItem[]): OrderedAssistantItem[] {
  const filtered = items.filter((item, index) => {
    if (item.kind !== "content" || item.block.type !== "text") return true;
    if (item.block.text.length === 0 || item.block.text.trim() !== "") return true;
    return isReasoningItem(items[index - 1]) && isReasoningItem(items[index + 1]);
  });
  return filtered.some((item) => !isReasoningItem(item)) ? filtered : items;
}

/**
 * Moves `tool_use` items to the end (preserving relative order) whenever a non-tool block appears
 * after the first tool call, except when a `reasoning -> tool_use(s) -> reasoning` sequence is
 * present (which must stay in place to preserve Anthropic thinking signatures).
 */
function moveToolUsesToEnd(items: OrderedAssistantItem[]): OrderedAssistantItem[] {
  let seenTool = false;
  let nonToolAfterTool = false;
  let previousContentIsReasoning = false;
  let toolSincePreviousContent = false;
  for (const item of items) {
    if (item.kind === "tool") {
      seenTool = true;
      toolSincePreviousContent = true;
      continue;
    }
    if (seenTool) nonToolAfterTool = true;
    const reasoning = isReasoningItem(item);
    if (reasoning && previousContentIsReasoning && toolSincePreviousContent) return items;
    previousContentIsReasoning = reasoning;
    toolSincePreviousContent = false;
  }
  if (!nonToolAfterTool) return items;
  return [
    ...items.filter((item) => item.kind !== "tool"),
    ...items.filter((item) => item.kind === "tool"),
  ];
}

/** Re-indexes a request copy after ordered folding so `transform.ts` emits the exact same order. */
function withOrderedItems(
  message: ModelInputMessage,
  items: OrderedAssistantItem[],
): ModelInputMessage {
  const content: ModelMessageContentBlock[] = [];
  const toolCalls: NonNullable<ModelInputMessage["toolCalls"]> = [];
  items.forEach((item, blockIndex) => {
    if (item.kind === "content") {
      content.push({ ...item.block, blockIndex } as ModelMessageContentBlock);
    } else {
      toolCalls.push({ ...item.call, blockIndex });
    }
  });
  return {
    ...message,
    content,
    ...(message.toolCalls ? { toolCalls } : {}),
  };
}

function isReasoningItem(item: OrderedAssistantItem | undefined): boolean {
  return item?.kind === "content" && item.block.type === "reasoning";
}

function maxBlockIndex(message: ModelInputMessage): number {
  const contentIndices = Array.isArray(message.content)
    ? message.content.map((block) => ("blockIndex" in block ? (block.blockIndex ?? -1) : -1))
    : [];
  const toolIndices = (message.toolCalls ?? []).map((call) => call.blockIndex ?? -1);
  return Math.max(-1, ...contentIndices, ...toolIndices);
}

function mapMessages(
  messages: ModelInputMessage[],
  map: (message: ModelInputMessage) => ModelInputMessage,
): ModelInputMessage[] {
  let result: ModelInputMessage[] | undefined;
  messages.forEach((message, index) => {
    const next = map(message);
    if (next === message) return;
    result ??= messages.slice();
    result[index] = next;
  });
  return result ?? messages;
}

/**
 * Repairs non-final assistant messages whose array content is empty or whitespace-only (with no
 * tool calls) in place with `(no content)`, without deleting the message. Core request projection
 * removes blank/reasoning-only assistants ahead of MCS placement; this guard covers direct callers
 * (such as MCP Apps sampling) while leaving string placeholders untouched.
 */
function repairEmptyAssistantContent(messages: ModelInputMessage[]): ModelInputMessage[] {
  let result: ModelInputMessage[] | undefined;

  for (let index = 0; index < messages.length - 1; index += 1) {
    const message = messages[index]!;
    if (
      message.role !== "assistant" ||
      !Array.isArray(message.content) ||
      !message.content.every((block) => block.type === "text" && block.text.trim().length === 0) ||
      hasToolCalls(message)
    ) {
      continue;
    }

    result ??= messages.slice();
    result[index] = {
      ...message,
      content: [{ type: "text", text: EMPTY_ASSISTANT_CONTENT_FALLBACK }],
    };
  }

  return result ?? messages;
}

function isSignedOrRedactedReasoning(block: ModelReasoningContentBlock): boolean {
  const anthropic = anthropicOptions(block.providerOptions);
  return (
    (typeof anthropic.signature === "string" && anthropic.signature.length > 0) ||
    typeof anthropic.redactedData === "string"
  );
}

function hasToolCalls(message: ModelInputMessage): boolean {
  return (message.toolCalls?.length ?? 0) > 0;
}

function anthropicOptions(providerOptions: unknown): Record<string, unknown> {
  if (!providerOptions || typeof providerOptions !== "object" || Array.isArray(providerOptions)) {
    return {};
  }
  const anthropic = (providerOptions as Record<string, unknown>).anthropic;
  return anthropic && typeof anthropic === "object" && !Array.isArray(anthropic)
    ? (anthropic as Record<string, unknown>)
    : {};
}

function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (error && typeof error === "object" && "message" in error) {
    return String((error as { message?: unknown }).message ?? "");
  }
  return String(error ?? "");
}
