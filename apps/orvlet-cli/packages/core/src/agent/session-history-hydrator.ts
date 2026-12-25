
import {
  adapterAppendedMessageEntries,
} from "./adapter-appended-messages.js";
import {
  runtimeInputMetadata,
} from "./runtime-input-presentation.js";
// ============================================================
// Session History Hydration - rebuild provider-visible context
// ============================================================

import {
  isPrivateComposerMessage,
} from "../session-context/private-messages.js";
import {
  hasOrderedAssistantBlocks,
  isBrowserTurnScreenshotPart,
  selectActiveConversationBranch,
} from "@orvlet/contracts";
import type {
  MessageId,
  MessageWithParts,
  ToolArtifactStorePort,
} from "@orvlet/contracts";


import {
  persistedTokenUsageBaseline,
} from "./message-history-usage.js";
import {
  buildAssistantEntries,
  createRuntimeAssistantEntry,
  hydrateLegacyProviderToolRounds,
  isProviderExecutedToolPartMetadata,
  providerToolResultFromPart,
  systemReminderAttachmentEntry,
  withSignedReasoningReset,
  type AssistantHistoryBlock,
  type MessageHistory,
  type ToolCallInput,
} from "./message-history.js";
import {
  compactActiveSessionMessages,
  isActiveCompactionBoundaryPart,
} from "./compact-session.js";
import {
  classifyCompactSummaryTaint,
  isCompactSummaryMessage,
} from "./compact-summary-provenance.js";
import {
  filePartToContentBlock,
  projectPersistedToolMediaContent,
} from "./file-part-hydration.js";
import {
  selectToolPartsForHistory,
} from "./tool-part-order.js";

import {
  dedupeParts,
  userEntriesFromParts,
  syntheticSystemReminderAttachmentFromParts,
  assistantTextFromParts,
  assistantReasoningFromParts,
  orderedAssistantContentBlocksFromParts,
  isToolPart,
  providerToolNameFromPart,
} from "./session-history-projection.js";

// specs/interrupted-turns.md: a call that was pending or running when the turn ended is never run
// again automatically; the model is told its outcome is unknown.
const INTERRUPTED_TOOL_RESULT =
  "The turn was interrupted while this tool call was running. Its outcome is unknown: it may or may not have taken effect. Check the current state before repeating it.";

export interface SessionHistoryHydrationResult {
  appliedMessageCount: number;
  interruptedToolCount: number;
  messageCount: number;
  partCount: number;
}

export async function hydrateMessageHistoryFromSession(input: {
  artifactStore?: ToolArtifactStorePort;
  branchCutAfterMessageId?: MessageId;
  history: MessageHistory;
  messages: MessageWithParts[];
  rewindCreatedMessageId?: MessageId;
  rewindKeptMessageIds?: readonly MessageId[];
  rewindTargetMessageId?: MessageId;
}): Promise<SessionHistoryHydrationResult> {
  const activeMessages = activeSessionMessages(input.messages, {
    branchCutAfterMessageId: input.branchCutAfterMessageId,
    rewindCreatedMessageId: input.rewindCreatedMessageId,
    rewindKeptMessageIds: input.rewindKeptMessageIds,
    rewindTargetMessageId: input.rewindTargetMessageId,
  });
  let appliedMessageCount = 0,
    interruptedToolCount = 0,
    partCount = 0;
  let summaryTaint: ReadonlyMap<string, boolean> | undefined;

  for (const message of activeMessages) {
    const parts = dedupeParts(message.parts);
    partCount += parts.length;
    // Composer shell rows and private `!!` messages are shown to the user only; a model sees a
    // `!command` output solely through its composer_context reminder
    // (specs/composer-context-references.md).
    if (isPrivateComposerMessage(message.info)) continue;

    if (message.info.role === "user") {
      const sharedContextStatus =
        message.info.source === "shared_context" &&
        message.info.metadata &&
        typeof message.info.metadata === "object"
          ? (message.info.metadata as Record<string, unknown>).sharedContextStatus
          : undefined;
      if (
        message.info.source === "shared_context" &&
        sharedContextStatus !== undefined &&
        sharedContextStatus !== "attached"
      ) {
        // Shared handover of pending/reserved context. Local candidates only; not shown to the user the first time.
        // Enter before sending provider history; attach after by runtime Injection is made once.
        continue;
      }
      // session Sustainable is raw synthetic notice, hydrate If packed in advance
      // user <system-reminder>, followed mid-conversation system projection will lose attachment source.
      const syntheticAttachment = syntheticSystemReminderAttachmentFromParts(parts);
      if (syntheticAttachment) {
        input.history.addEntries([
          {
            ...systemReminderAttachmentEntry(syntheticAttachment.source, syntheticAttachment.content),
            metadata: syntheticAttachment.metadata,
          },
        ]);
        appliedMessageCount++;
        continue;
      }

      const entries = await userEntriesFromParts(parts, input.artifactStore);
      if (entries.length === 0) continue;
      const presentation = runtimeInputMetadata(
        (message.info.metadata as Record<string, unknown> | undefined)?.inputPresentation,
      );
      const presented = presentation
        ? entries.map((entry) =>
            entry.kind === "attachment" ? entry : { ...entry, metadata: presentation },
          )
        : entries;
      // A summary built from outside content stays out of memory extraction after a cold reload
      // (specs/model-context-compaction.md, "Summary provenance").
      summaryTaint ??= isCompactSummaryMessage(message) ? classifyCompactSummaryTaint(input.messages) : undefined;
      const tainted = isCompactSummaryMessage(message) && summaryTaint?.get(String(message.info.id)) !== false;
      input.history.addEntries(
        tainted ? presented.map((entry) => ({ ...entry, derivedFromExternalContent: true as const })) : presented,
      );
      appliedMessageCount++;
      continue;
    }

    const adapterEntries = adapterAppendedMessageEntries(message.info.metadata?.adapterAppendedMessages);
    const toolParts = selectToolPartsForHistory(
      parts.filter(isToolPart).filter((part) => !isBrowserTurnScreenshotPart(part)),
    );
    const providerToolParts = toolParts.filter((part) =>
      isProviderExecutedToolPartMetadata(part.metadata),
    );
    const localToolParts = toolParts.filter(
      (part) => !isProviderExecutedToolPartMetadata(part.metadata),
    );
    const modelRef =
      message.info.modelId && message.info.providerId
        ? { modelId: message.info.modelId, providerId: message.info.providerId }
        : undefined;
    const keepEmptyFinal = Boolean(persistedTokenUsageBaseline(message.info.tokens));
    const signedReasoningReset = message.info.metadata?.signedReasoningReset === true;
    const messageGroupKey = String(message.info.id);

    if (hasOrderedAssistantBlocks(parts)) {
      const orderedBlocks: AssistantHistoryBlock[] = [
        ...orderedAssistantContentBlocksFromParts(parts),
        ...localToolParts.map(
          (part): AssistantHistoryBlock => ({
            kind: "tool",
            call: {
              id: part.callID,
              input: part.state.input,
              name: providerToolNameFromPart(part),
              blockIndex: part.blockIndex,
            },
          }),
        ),
        ...providerToolParts.map((part): AssistantHistoryBlock => {
          const outcome = providerToolResultFromPart(part, INTERRUPTED_TOOL_RESULT);
          if (outcome.interrupted) interruptedToolCount++;
          return {
            kind: "provider_tool",
            call: {
              id: part.callID,
              input: part.state.input,
              name: providerToolNameFromPart(part),
              blockIndex: part.blockIndex,
            },
            result: { output: outcome.output, isError: outcome.isError },
          };
        }),
      ];
      const assistantEntries = buildAssistantEntries({
        blocks: orderedBlocks,
        model: modelRef,
        tokens: message.info.tokens,
        groupKey: messageGroupKey,
        keepEmptyFinal,
      });
      if (assistantEntries.length === 0 && adapterEntries.length === 0) {
        continue;
      }
      input.history.addEntries(adapterEntries);
      input.history.addEntries(
        signedReasoningReset ? withSignedReasoningReset(assistantEntries) : assistantEntries,
      );
      appliedMessageCount++;
    } else if (providerToolParts.length > 0) {
      const hydrated = hydrateLegacyProviderToolRounds({
        parts,
        providerToolParts,
        localToolParts,
        model: modelRef,
        groupKey: messageGroupKey,
        interruptedResult: INTERRUPTED_TOOL_RESULT,
      });
      interruptedToolCount += hydrated.interruptedCount;
      if (hydrated.entries.length === 0 && adapterEntries.length === 0) {
        continue;
      }
      input.history.addEntries(adapterEntries);
      input.history.addEntries(
        signedReasoningReset ? withSignedReasoningReset(hydrated.entries) : hydrated.entries,
      );
      appliedMessageCount++;
    } else {
      const text = assistantTextFromParts(parts);
      const reasoning = assistantReasoningFromParts(parts);
      // Preserve an empty assistant with persisted provider usage as a context-estimation anchor.
      if (
        text.trim().length === 0 &&
        reasoning.length === 0 &&
        localToolParts.length === 0 &&
        !keepEmptyFinal &&
        adapterEntries.length === 0
      ) {
        continue;
      }

      input.history.addEntries(adapterEntries);
      const legacyEntry = createRuntimeAssistantEntry(
        text,
        localToolParts.map(
          (part): ToolCallInput => ({
            id: part.callID,
            input: part.state.input,
            name: providerToolNameFromPart(part),
          }),
        ),
        reasoning,
        modelRef,
        message.info.tokens,
      );
      input.history.addEntries(
        signedReasoningReset ? withSignedReasoningReset([legacyEntry]) : [legacyEntry],
      );
      appliedMessageCount++;
    }

    for (const part of localToolParts) {
      const providerToolName = providerToolNameFromPart(part);
      if (part.state.status === "completed") {
        // live tool result Use structured media, but old read-only fetch output The summary,
        // resulting in loss after model change or cold recovery Read/MCP The real media is created.
        const attachmentBlocks = part.state.attachments
          ? await Promise.all(
              part.state.attachments.map((attachment) =>
                filePartToContentBlock(attachment, input.artifactStore),
              ),
            )
          : [];
        // previous completed part There may also be attachments; Only fully effective layout to prove
        // They belong to the new provider-visible Media content must be retained when it is missing or damaged legacy output.
        const projectedMediaContent =
          attachmentBlocks.length > 0
            ? projectPersistedToolMediaContent(
                part.state.metadata?.modelContentLayout,
                attachmentBlocks,
              )
            : undefined;
        const content = projectedMediaContent ?? part.state.output;
        const untrustedContent =
          part.state.metadata?.untrustedContent === "file" || part.state.metadata?.untrustedContent === "outside"
            ? part.state.metadata.untrustedContent
            : undefined;
        input.history.addToolResult(part.callID, providerToolName, content, true, undefined, untrustedContent);
        continue;
      }

      if (part.state.status === "error") {
        const persistedModelContent = part.state.metadata?.modelContent;
        // Use of real-time links ToolExecutionResult.modelContent, The old logic is only restored
        // toward UI / The Diary state.error; Prefer to persistence string compatible with old session.
        input.history.addToolResult(
          part.callID,
          providerToolName,
          typeof persistedModelContent === "string" ? persistedModelContent : part.state.error,
          false,
        );
        continue;
      }

      interruptedToolCount++;
      input.history.addToolResult(part.callID, providerToolName, INTERRUPTED_TOOL_RESULT, false);
    }
  }

  return {
    appliedMessageCount,
    interruptedToolCount,
    messageCount: activeMessages.length,
    partCount,
  };
}

export function activeSessionMessages(
  messages: MessageWithParts[],
  options: {
    branchCutAfterMessageId?: MessageId;
    includeCompactPreservedSegment?: boolean;
    rewindCreatedMessageId?: MessageId;
    rewindKeptMessageIds?: readonly MessageId[];
    rewindTargetMessageId?: MessageId;
  } = {},
): MessageWithParts[] {
  if (!options.branchCutAfterMessageId) {
    // No old data branch cut, Continue to use compact-first/createdMessageID Compatibility; cannot be
    // Historically illegal compact Previous kept IDs Explain to new branch, The change therefore has both a cold recovery result.
    let legacyCompactIndex = -1;
    for (let index = messages.length - 1; index >= 0; index--) {
      if (messages[index]!.parts.some(isActiveCompactionBoundaryPart)) {
        legacyCompactIndex = index;
        break;
      }
    }
    const compactActiveMessages =
      legacyCompactIndex >= 0
        ? compactActiveSessionMessages(
            messages,
            legacyCompactIndex,
            options.includeCompactPreservedSegment !== false,
          )
        : messages;
    if (options.rewindKeptMessageIds && legacyCompactIndex >= 0) {
      const postCompactIds = new Set(
        messages.slice(legacyCompactIndex).map((message) => message.info.id),
      );
      if (!options.rewindKeptMessageIds.some((messageId) => postCompactIds.has(messageId))) {
        return compactActiveMessages;
      }
    }
    return selectActiveConversationBranch(compactActiveMessages, options);
  }

  // The Last compact boundary. The order will, on the contrary, compact Previous kept prefix Never can be recovered.
  const branchActiveMessages = selectActiveConversationBranch(messages, options);
  let lastCompactionIndex = -1;
  for (let index = branchActiveMessages.length - 1; index >= 0; index--) {
    if (branchActiveMessages[index]!.parts.some(isActiveCompactionBoundaryPart)) {
      lastCompactionIndex = index;
      break;
    }
  }
  return lastCompactionIndex >= 0
    ? compactActiveSessionMessages(
        branchActiveMessages,
        lastCompactionIndex,
        options.includeCompactPreservedSegment !== false,
      )
    : branchActiveMessages;
}
