import {
  ProviderEntryOrigins,
  isPresentedInput,
  projectIncomingMessageEntries,
} from "./provider-entry-origins.js";
import {
  projectMidConversationSystemEntries,
  moveLegacySystemRemindersAfterToolResultRun,
  isToolResultUserMessage,
  type ProjectedRuntimeMessageEntry,
} from "./provider-mid-conversation-system.js";
import type { ModelMessageContent, ModelMessageContentBlock } from "@orvlet/contracts";
import type { ModelInputMessage, RuntimeMessageEntry } from "../../agent/message-history.js";
import {
  cloneModelInputMessage,
  cloneModelMessageContent,
  isKnownSystemReminderSource,
  isRuntimeAttachmentEntry,
} from "../../agent/message-history.js";
import {
  getSystemReminderDescriptor,
  isMidConversationSystemSource,
  wrapSystemReminderForSource,
  type SystemReminderSource,
} from "../../system-reminder/source.js";
import { reorderPromptContextForWire } from "./prompt-context-order.js";
import { relocateForeignReasoningInProviderMessages } from "./foreign-reasoning-relocation.js";

export interface ProviderRequestMessageProjectionResult {
  messages: ModelInputMessage[];
  /** Only for internal association; runtime metadata must not enter `messages`. */
  sourceEntries: Array<RuntimeMessageEntry | undefined>;
  diagnostics: {
    bubbledAttachmentEntryCount: number;
    latestRealUserMessageIndex?: number;
    strippedRuntimeMetaCount: number;
    cacheControlIndex?: number;
  };
}

// Combining adjacent user messages is the Anthropic provider protocol's ordering responsibility;
// MCS/provider projection stays provider-neutral, avoiding impact on the OpenAI-compatible request format.
const ENABLE_MCS_ADJACENT_USER_MERGE = false;
// Adapter placeholder text for repaired empty assistant replies; treat as blank when filtering.
const EMPTY_ASSISTANT_CONTENT_PLACEHOLDER = "(no content)";

// State changes must keep their causal position relative to older target continuations.
const NON_BUBBLING_ATTACHMENT_SOURCES: ReadonlySet<SystemReminderSource> = new Set([
  "goal_state_change",
  "local_reply_format",
]);

export function buildProviderRequestMessages(input: {
  entries: readonly RuntimeMessageEntry[];
  applyCacheControl?: boolean;
  skipCacheWrite?: boolean;
  useMidConversationSystem?: boolean;
  /**
   * When true (Anthropic Messages models), drop assistant messages with no visible content
   * (only reasoning and/or whitespace blocks, no tool calls) BEFORE bubbling and MCS placement.
   */
  dropReasoningOnlyOrBlankAssistants?: boolean;
  /**
   * When set, drop `reasoning` blocks from assistant messages stamped with a different
   * provider (row 3454) and mark the omission, before cache-control finalization.
   */
  targetProviderId?: string;
}): ProviderRequestMessageProjectionResult {
  const useMidConversationSystem = input.useMidConversationSystem !== false;
  const origins = new ProviderEntryOrigins();
  // Drop blank/reasoning-only assistants first so attachment bubbling and MCS system placement
  // never anchor a mid-conversation `system` message before an assistant that later vanishes,
  // while carrying any pruned `signedReasoningReset` boundary forward to the next surviving anchor.
  const { entries: presentEntries, trailingSignedReasoningReset } =
    input.dropReasoningOnlyOrBlankAssistants === true
      ? pruneReasoningOnlyOrBlankAssistants(input.entries)
      : { entries: input.entries, trailingSignedReasoningReset: false };
  const reorderResult = reorderAttachmentLikeEntries(
    projectIncomingMessageEntries(presentEntries, origins),
  );
  const midSystemProjection = useMidConversationSystem
    ? projectMidConversationSystemEntries(reorderResult.entries, origins)
    : { entries: reorderResult.entries };
  const projectedEntries = moveLegacySystemRemindersAfterToolResultRun(midSystemProjection.entries);
  // The media-budget in provider-clean messages must be discharged before the metadata record.
  // After indexing the latest real user of the projection, to avoid a literal user system-reminder being mistaken for meta.
  const latestRealUserMessageIndex = findLatestRealUserEntryIndex(projectedEntries, origins);
  const renderedMessages = projectedEntries.map(renderProjectedEntryToModelMessage);
  const mergeResult = ENABLE_MCS_ADJACENT_USER_MERGE
    ? mergeAdjacentUserMessages(renderedMessages)
    : skipAdjacentUserMessageMerge(renderedMessages);
  let messages = reorderPromptContextForWire(mergeResult.messages).messages;
  if (trailingSignedReasoningReset) {
    const lastIndex = messages.length - 1;
    const lastMessage = lastIndex >= 0 ? messages[lastIndex] : undefined;
    if (lastMessage && lastMessage.role !== "assistant" && lastMessage.signedReasoningReset !== true) {
      messages[lastIndex] = { ...lastMessage, signedReasoningReset: true };
    }
  }
  // Foreign-provider reasoning is relocated only for the wire request, after ordering and
  // before cache-control finalization (row 3454); stored history keeps its reasoning blocks.
  messages = relocateForeignReasoningInProviderMessages(messages, input.targetProviderId);
  const sourceEntries: Array<RuntimeMessageEntry | undefined> = [];
  for (const [projectedIndex, mergedIndex] of mergeResult.indexMap.entries()) {
    if (sourceEntries[mergedIndex] !== undefined) continue;
    const entry = projectedEntries[projectedIndex];
    if (entry) sourceEntries[mergedIndex] = origins.representative(entry);
  }
  const finalLatestRealUserMessageIndex =
    latestRealUserMessageIndex >= 0 ? (mergeResult.indexMap[latestRealUserMessageIndex] ?? -1) : -1;
  const cacheControlIndex =
    input.applyCacheControl === true
      ? finalizeLatestNonSystemMessageCacheControl(messages, {
          skipCacheWrite: input.skipCacheWrite === true,
        })
      : undefined;

  return {
    messages,
    sourceEntries,
    diagnostics: {
      bubbledAttachmentEntryCount: reorderResult.bubbledAttachmentEntryCount,
      // New tags can prove "no real users"; ignoring the index will allow the media budget to repeat the source under the user role.
      ...(finalLatestRealUserMessageIndex >= 0 || input.entries.some(isPresentedInput)
        ? { latestRealUserMessageIndex: finalLatestRealUserMessageIndex }
        : {}),
      strippedRuntimeMetaCount: input.entries.filter((entry) => entry.metadata).length,
      ...(cacheControlIndex !== undefined ? { cacheControlIndex } : {}),
    },
  };
}

/**
 * Drops reasoning-only and blank/placeholder assistant entries pre-MCS while retaining any
 * `signedReasoningReset: true` boundary: the marker moves forward onto the first surviving
 * assistant after the pruned entry, or sets `trailingSignedReasoningReset` when no surviving
 * assistant follows yet.
 */
function pruneReasoningOnlyOrBlankAssistants(entries: readonly RuntimeMessageEntry[]): {
  entries: RuntimeMessageEntry[];
  trailingSignedReasoningReset: boolean;
} {
  const retained: RuntimeMessageEntry[] = [];
  let pendingSignedReasoningReset = false;

  for (const entry of entries) {
    if (isReasoningOnlyOrBlankAssistant(entry)) {
      if (!isRuntimeAttachmentEntry(entry) && entry.message.signedReasoningReset === true) {
        pendingSignedReasoningReset = true;
      }
      continue;
    }
    if (
      pendingSignedReasoningReset &&
      !isRuntimeAttachmentEntry(entry) &&
      entry.message.role === "assistant"
    ) {
      retained.push(
        entry.message.signedReasoningReset === true
          ? entry
          : {
              ...entry,
              message: { ...entry.message, signedReasoningReset: true },
            },
      );
      pendingSignedReasoningReset = false;
      continue;
    }
    retained.push(entry);
  }

  return {
    entries: retained,
    trailingSignedReasoningReset: pendingSignedReasoningReset,
  };
}

/**
 * Identifies assistant messages that have no tool calls and no visible content (every block is
 * reasoning or blank/placeholder text). String content and empty arrays are intentionally kept so
 * empty usage-anchor assistants survive projection unchanged.
 */
function isReasoningOnlyOrBlankAssistant(entry: RuntimeMessageEntry): boolean {
  if (isRuntimeAttachmentEntry(entry)) return false;
  const { role, content, toolCalls } = entry.message;
  if (role !== "assistant" || (toolCalls?.length ?? 0) > 0) return false;
  if (typeof content === "string" || content.length === 0) return false;
  return content.every(
    (block) =>
      block.type === "reasoning" ||
      (block.type === "text" &&
        (block.text.trim().length === 0 ||
          block.text.trim() === EMPTY_ASSISTANT_CONTENT_PLACEHOLDER)),
  );
}

interface AttachmentReorderResult {
  entries: RuntimeMessageEntry[];
  bubbledAttachmentEntryCount: number;
}

function reorderAttachmentLikeEntries(
  entries: readonly RuntimeMessageEntry[],
): AttachmentReorderResult {
  const result: RuntimeMessageEntry[] = [];
  const pending: RuntimeMessageEntry[] = [];
  let bubbledAttachmentEntryCount = 0;

  for (let index = entries.length - 1; index >= 0; index--) {
    const entry = entries[index]!;
    if (isAttachmentLikeUserEntry(entry)) {
      pending.push(entry);
      continue;
    }

    if (
      (isPresentedInput(entry) ||
        (!isRuntimeAttachmentEntry(entry) && isBubbleStop(entry.message))) &&
      pending.length > 0
    ) {
      result.push(...pending);
      bubbledAttachmentEntryCount += pending.length;
      pending.length = 0;
    }
    result.push(entry);
  }

  if (pending.length > 0) {
    result.push(...pending);
    bubbledAttachmentEntryCount += pending.length;
  }

  result.reverse();
  return { entries: result, bubbledAttachmentEntryCount };
}

function isAttachmentLikeUserEntry(entry: RuntimeMessageEntry): boolean {
  if (isPresentedInput(entry)) return false;
  if (isRuntimeAttachmentEntry(entry)) {
    const source = entry.metadata.source;
    if (!isKnownSystemReminderSource(source)) return false;
    if (NON_BUBBLING_ATTACHMENT_SOURCES.has(source)) return false;
    const descriptor = getSystemReminderDescriptor(source);
    if (descriptor.channel === "history_continuity") return false;
    return (
      descriptor.isMeta &&
      descriptor.providerVisibility === "provider_visible" &&
      descriptor.channel !== "tool_result" &&
      descriptor.channel !== "real_user"
    );
  }

  if (entry.message.role !== "user") return false;
  if (isToolResultUserMessage(entry.message)) return false;
  const source = entry.metadata?.source;
  if (!source || source === "real_user") return false;
  if (source === "legacy_synthetic") return true;
  if (!isKnownSystemReminderSource(source)) return false;
  if (isMidConversationSystemSource(source)) return false;

  const descriptor = getSystemReminderDescriptor(source);
  if (descriptor.channel === "history_continuity") return false;
  return (
    descriptor.isMeta &&
    descriptor.providerVisibility === "provider_visible" &&
    descriptor.channel !== "tool_result" &&
    descriptor.channel !== "real_user"
  );
}

function isBubbleStop(message: ModelInputMessage): boolean {
  return (
    message.role === "system" ||
    message.role === "assistant" ||
    message.role === "tool" ||
    isToolResultUserMessage(message)
  );
}

function renderProjectedEntryToModelMessage(
  entry: ProjectedRuntimeMessageEntry,
): ModelInputMessage {
  if (isRuntimeAttachmentEntry(entry)) {
    const source = entry.metadata.source;
    if (!isKnownSystemReminderSource(source)) {
      throw new Error(`Attachment source ${source} is not a system reminder source`);
    }
    const message: ModelInputMessage = {
      role: "user",
      // incoming The load may also contain closed labels; unified in provider When packing is changed canonical The original text is unchanged.
      content: wrapSystemReminderForSource(source, entry.content),
    };
    if (entry.cacheControl) {
      message.cacheControl = { ...entry.cacheControl };
    }
    return message;
  }
  return cloneModelInputMessage(entry.message);
}

interface MessageMergeResult {
  messages: ModelInputMessage[];
  indexMap: number[];
}

function mergeAdjacentUserMessages(messages: readonly ModelInputMessage[]): MessageMergeResult {
  const merged: ModelInputMessage[] = [];
  const indexMap: number[] = [];

  for (let index = 0; index < messages.length; index++) {
    const message = messages[index]!;
    const previous = merged.at(-1);
    if (previous && canMergeAdjacentUserMessages(previous, message)) {
      const mergedIndex = merged.length - 1;
      merged[mergedIndex] = mergeUserMessages(previous, message);
      indexMap[index] = mergedIndex;
      continue;
    }

    indexMap[index] = merged.length;
    merged.push(message);
  }

  return { messages: merged, indexMap };
}

function skipAdjacentUserMessageMerge(messages: readonly ModelInputMessage[]): MessageMergeResult {
  return {
    messages: [...messages],
    indexMap: messages.map((_, index) => index),
  };
}

function canMergeAdjacentUserMessages(
  previous: ModelInputMessage,
  next: ModelInputMessage,
): boolean {
  if (previous.role !== "user" || next.role !== "user") return false;
  return !isToolResultUserMessage(previous) && !isToolResultUserMessage(next);
}

function mergeUserMessages(
  previous: ModelInputMessage,
  next: ModelInputMessage,
): ModelInputMessage {
  const merged: ModelInputMessage = {
    role: "user",
    content: mergeUserContent(previous.content, next.content),
  };
  const cacheControl = next.cacheControl ?? previous.cacheControl;
  if (cacheControl) merged.cacheControl = { ...cacheControl };
  if (previous.signedReasoningReset === true || next.signedReasoningReset === true) {
    merged.signedReasoningReset = true;
  }
  return merged;
}

function mergeUserContent(
  previous: ModelMessageContent,
  next: ModelMessageContent,
): ModelMessageContentBlock[] {
  const previousBlocks = modelContentToMergeBlocks(previous);
  const nextBlocks = modelContentToMergeBlocks(next);
  const previousLast = previousBlocks.at(-1);
  const nextFirst = nextBlocks[0];

  if (previousLast?.type === "text" && nextFirst?.type === "text") {
    previousBlocks[previousBlocks.length - 1] = {
      ...previousLast,
      text: `${previousLast.text}\n`,
    };
  }

  return [...previousBlocks, ...nextBlocks];
}

function modelContentToMergeBlocks(content: ModelMessageContent): ModelMessageContentBlock[] {
  if (typeof content === "string") {
    return [{ type: "text", text: content }];
  }
  return cloneModelMessageContent(content) as ModelMessageContentBlock[];
}

function findLatestRealUserEntryIndex(
  entries: readonly ProjectedRuntimeMessageEntry[],
  origins: ProviderEntryOrigins,
): number {
  return entries.findLastIndex((entry) => origins.hasRealUser(entry));
}

function finalizeLatestNonSystemMessageCacheControl(
  messages: ModelInputMessage[],
  options: { skipCacheWrite?: boolean } = {},
): number | undefined {
  clearNonSystemMessageCacheControl(messages);

  const latestIndex = findPreviousNonSystemMessageIndex(messages, messages.length - 1);
  if (latestIndex === undefined) return undefined;

  // But not as cache write breakpoint, marker to move forward compact prompt The previous real post.
  const cacheControlIndex =
    options.skipCacheWrite === true
      ? findPreviousNonSystemMessageIndex(messages, latestIndex - 1)
      : latestIndex;
  if (cacheControlIndex === undefined) return undefined;

  const message = messages[cacheControlIndex]!;
  messages[cacheControlIndex] = {
    ...message,
    cacheControl: { type: "ephemeral" },
  };
  return cacheControlIndex;
}

function findPreviousNonSystemMessageIndex(
  messages: readonly ModelInputMessage[],
  startIndex: number,
): number | undefined {
  for (let index = Math.min(startIndex, messages.length - 1); index >= 0; index--) {
    if (messages[index]?.role !== "system") return index;
  }
  return undefined;
}

function clearNonSystemMessageCacheControl(messages: ModelInputMessage[]): void {
  for (let index = 0; index < messages.length; index++) {
    const message = messages[index]!;
    if (message.role === "system" || !message.cacheControl) continue;
    const { cacheControl: _cacheControl, ...messageWithoutCacheControl } = message;
    messages[index] = messageWithoutCacheControl;
  }
}
