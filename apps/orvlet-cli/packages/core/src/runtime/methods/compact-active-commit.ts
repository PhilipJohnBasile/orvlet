import { SEND_MESSAGE_TOOL_NAME } from "@orvlet/contracts";
import {
  CompactTimelineStatus,
  SessionEventType,
  createMessageId,
  buildCompactSummaryMessage,
  buildManualCompactBoundary,
  createCompactBoundaryId,
} from "../deps.js";
import {
  buildCompactTaskStatusEntries,
  countCompactPreservedRuntimeMessages,
  buildPostCompactRuntimeEntries,
  estimateRuntimeEntryTokens,
  readApprovedPlanFileReferenceEntry,
  readFreshMemoryIndexReadFileStateEntry,
  replaceReadFileStateAfterCompact,
  restorePostCompactFiles,
  throwIfTurnAborted,
} from "../helpers/index.js";
import { setReadFileStateEntry } from "../../tool/read-file-state.js";
import type { AgentRuntimeInternal } from "../internal.js";
import { markSkillReattachPending } from "../skill-reattach.js";
import { forgetMainRequestUsageAfterCompaction } from "./prompt-cache-facts.js";
import { legacySyntheticRuntimeMetadata } from "../../agent/message-history.js";
import { selectPersistedCompactTail } from "../helpers/compact-preservation.js";
import { holdsExternalContent } from "../helpers/memory-extraction-entries.js";
import { persistCompactTimelineEvent } from "./compact-active-helpers.js";
import { filterTurnLocalRequestEntries, preserveCanonicalContextPrefix } from "./turn-output-token-continuation.js";
import type { ActiveCompactResult, ActiveCompactCommitInput } from "./compact-active-contracts.js";

/** The summary shown behind the transcript marker: trimmed and cut to the contract's 20,000-character bound (row 2422). */
export function boundedCompactSummaryText(summary: string): string | undefined {
  const text = summary.trim();
  if (!text) return undefined;
  return text.length > 20_000 ? `${text.slice(0, 19_999)}…` : text;
}

export async function commitActiveCompactSummary(
  this: AgentRuntimeInternal,
  input: ActiveCompactCommitInput & { usedExtensionSummary: boolean },
): Promise<ActiveCompactResult> {
  const { options, customInstructions, turnTraceContext, events, compactModel, activeEntries, trigger, useMidConversationSystem, selection, attempt, compactTimeline, preCompactTokenCount, summary, summaryTraceContext, modelResult, providerPostCompactTokenCount, maxAttempts, compactReason, phase, lastSummarizedMessageId, usedExtensionSummary } = input;
      const persistedSummary = summary;
      const [planFileReferenceEntry, fileRestore, memoryIndexReadFileStateEntry] =
        await Promise.all([
          this.fileSystemPort
            ? readApprovedPlanFileReferenceEntry({
                abortSignal: options.abortSignal,
                fileSystemPort: this.fileSystemPort,
                sessionId: this.sessionId,
                traceContext: summaryTraceContext,
                workspaceRoot: this.workspaceRoot,
              })
            : undefined,
          restorePostCompactFiles(this, {
            abortSignal: options.abortSignal,
            contextWindow: compactModel.properties.contextWindow,
            preservedEntries: selection.preservedEntries,
            traceContext: summaryTraceContext,
          }),
          readFreshMemoryIndexReadFileStateEntry(this, {
            abortSignal: options.abortSignal,
            traceContext: summaryTraceContext,
          }),
        ]);
      throwIfTurnAborted(options.abortSignal);
      const continuationToolNames = this.getTools(options.model ?? compactModel).map(
        (tool) => tool.name,
      );
      const taskStatusEntries = buildCompactTaskStatusEntries({
        branchGeneration: this.branchGeneration,
        canContinueAgent: continuationToolNames.includes(SEND_MESSAGE_TOOL_NAME),
        canReadOutputFile:
          continuationToolNames.includes("Read") || continuationToolNames.includes("Bash"),
        now: this.now(),
        tasks: Object.values(this.runtimeTaskRegistry.all()),
      });
      const postCompactReminderEntries = [
        ...fileRestore.entries,
        ...taskStatusEntries,
        ...(planFileReferenceEntry ? [planFileReferenceEntry] : []),
      ];

      if (modelResult) {
        const modelCompleteEvent = this.createEvent(
          SessionEventType.ModelComplete,
          {
            content: summary,
            stopReason: modelResult.finishReason,
            usage: modelResult.usage,
            querySource: "compact",
            toolCallCount: 0,
          },
          summaryTraceContext,
        );
        await this.appendEvent(modelCompleteEvent, summaryTraceContext);
        events.push(modelCompleteEvent);
      }

      const summaryMessageId = createMessageId();
      const summaryMessageContent = buildCompactSummaryMessage(persistedSummary, {
        suppressFollowup: true,
      });
      // Continue No matching Session message; none store The statistics cannot count it in the retention record.
      const recordablePreservedEntries = filterTurnLocalRequestEntries(selection.preservedEntries);
      // "Summarize up to here" keeps exactly the stored messages from the chosen one (specs/partial-compaction.md).
      const preservation = selection.upTo
        ? {
            keptMessageCount: selection.upTo.keptMessageCount,
            preservedSegment: { anchorMessageId: summaryMessageId, ...selection.upTo.preservedSegment },
          }
        : this.sessionStore
        ? await selectPersistedCompactTail({
            sessionStore: this.sessionStore,
            sessionId: this.sessionId,
            groupsPreserved: selection.currentSelection.groupsPreserved,
            summaryMessageId,
          })
        : { keptMessageCount: countCompactPreservedRuntimeMessages(recordablePreservedEntries) };
      const postCompactEntries = buildPostCompactRuntimeEntries(
        activeEntries,
        {
          message: {
            role: "user",
            content: summaryMessageContent,
          },
          metadata: legacySyntheticRuntimeMetadata(),
        },
        {
          postCompactReminderEntries,
          preservedEntries: selection.preservedEntries,
        },
      );
      const truePostCompactTokenCount = estimateRuntimeEntryTokens(postCompactEntries, {
        useMidConversationSystem,
      });
      const postCompactTokenCount = providerPostCompactTokenCount ?? truePostCompactTokenCount;
      const compactBoundary = buildManualCompactBoundary({
        boundaryId: createCompactBoundaryId(),
        autoCompactThreshold: options.autoCompactThreshold,
        compactReason,
        customInstructions,
        lastSummarizedMessageId,
        phase,
        postCompactTokenCount,
        preCompactTokenCount,
        summarizedMessageCount: selection.entriesToSummarize.length,
        summaryMessageId,
        summarySource: usedExtensionSummary ? "extension" : "model",
        traceContext: turnTraceContext,
        trigger,
        ...(selection.currentSelection.groupsPreserved > 0 || selection.upTo
          ? {
              keptMessageCount: preservation.keptMessageCount,
            }
          : {}),
        preservedSegment: preservation.preservedSegment,
        truePostCompactTokenCount,
        willRetriggerNextTurn:
          options.autoCompactThreshold !== undefined
            ? truePostCompactTokenCount >= options.autoCompactThreshold
            : undefined,
      });

      throwIfTurnAborted(options.abortSignal);
      await this.persistCompactSummary(
        summaryMessageId,
        summaryMessageContent,
        persistedSummary,
        compactBoundary,
        summaryTraceContext,
        {
          // specs/model-context-compaction.md, "Summary provenance".
          derivedFromExternalContent: holdsExternalContent(activeEntries),
          ...(modelResult ? { model: compactModel } : {}),
          operationId: compactTimeline.operationId,
          postCompactReminderEntries,
        },
      );

      const compactBoundaryEvent = this.createEvent(
        SessionEventType.CompactBoundary,
        compactBoundary,
        turnTraceContext,
      );
      await this.appendEvent(compactBoundaryEvent, turnTraceContext);
      events.push(compactBoundaryEvent);

      const summaryText = boundedCompactSummaryText(persistedSummary);
      const compactCompletedPayload = this.buildCompactTimelinePayload(compactTimeline, {
        ...(maxAttempts > 1 ? { attempt, maxAttempts } : {}),
        boundaryId: compactBoundary.boundaryId,
        endedAt: Date.now(),
        postCompactTokenCount,
        replace: true,
        status: CompactTimelineStatus.Completed,
        summaryMessageId,
        ...(summaryText ? { summaryText } : {}),
        tailStartMessageId: lastSummarizedMessageId,
        truePostCompactTokenCount,
      });
      await persistCompactTimelineEvent(
        this,
        SessionEventType.CompactCompleted,
        compactCompletedPayload,
        turnTraceContext,
        events,
      );

      this.latestConversationMessageId = summaryMessageId;
      const recordablePostCompactEntries = filterTurnLocalRequestEntries(postCompactEntries);
      this.messageHistory.replaceMessages(
        options.activeEntries
          ? preserveCanonicalContextPrefix(
              this.messageHistory.borrowReadOnlyRuntimeEntries(),
              recordablePostCompactEntries,
            )
          : recordablePostCompactEntries,
      );
      replaceReadFileStateAfterCompact(this.readFileState, fileRestore.readFileStateEntries);
      if (memoryIndexReadFileStateEntry) {
        setReadFileStateEntry(this.readFileState, memoryIndexReadFileStateEntry, {
          replacePathEntries: true,
        });
      }
      markSkillReattachPending(this);
      // The next step re-sends the full current plugin instruction set as `added`
      // (specs/plugin-keyed-instructions.md).
      this.pluginInstructions.resetSent();
      forgetMainRequestUsageAfterCompaction(this);
      return {
        displayText: "Compacted",
        entries: postCompactEntries,
        outcome: "compacted",
        tokenCount: postCompactTokenCount,
      };
}
