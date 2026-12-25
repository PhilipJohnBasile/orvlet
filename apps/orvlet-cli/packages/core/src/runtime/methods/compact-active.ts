import {
  CompactPhase,
  CompactReason,
  CompactTrigger,
  CompactTimelineStatus,
  SessionEventType,
  createChildTraceContext,
  isCoreError,
  createMessageId,
  createPartId,
  traceContextToLogContext,
  formatCompactSummary,
  type SessionEvent,
  type TraceContext,
  type Model,
  type MessageId,
  CoreErrorType,
  createCoreError,
} from "../deps.js";
import { resolvePersistedCompactUpTo, selectCompactEntriesUpTo } from "../helpers/compact-up-to.js";
import {
  defaultCompactPhaseForTrigger,
  defaultCompactReasonForTrigger,
  compactFailureReasonFromError,
  estimateRuntimeEntryTokens,
  getRuntimeEntriesToSummarize,
  hasEnoughRuntimeEntriesToCompact,
  throwIfTurnAborted,
  isTurnCancellationError,
} from "../helpers/index.js";
import type { CompactTimelineContext, RuntimeModelTextResult } from "../types.js";
import type { AgentRuntimeInternal } from "../internal.js";
import type { CompactAttemptOutcome } from "./turn-loop-state.js";
import type { RuntimeMessageEntry } from "../../agent/message-history.js";
import { isMainSessionTask } from "../helpers/runtime-tool-eligibility.js";
import { invokeExtensionCompactionProvider } from "../../extensions/custom-compaction.js";
import { persistCompactTimelineEvent } from "./compact-active-helpers.js";
import { createRuntimeModel } from "./runtime-model.js";
import type { ActiveCompactSelection } from "./compact-active-contracts.js";
import { requestActiveCompactSummary } from "./compact-active-model.js";
import { commitActiveCompactSummary } from "./compact-active-commit.js";
import { selectInitialCompactEntriesForActiveConversation, selectCompactionModel } from "./compact-active-selection.js";

const AUTO_COMPACT_MAX_ATTEMPTS = 3;
/** Wait before automatic attempt n+1 is n times this long, so the chat can show what is retrying and when. */
const AUTO_COMPACT_RETRY_DELAY_MS = 2_000;
export async function compactActiveConversation(
  this: AgentRuntimeInternal,
  customInstructions: string | undefined,
  turnTraceContext: TraceContext,
  events: SessionEvent[],
  options: {
    abortSignal?: AbortSignal;
    compactContextTelemetry?: {
      inputTokens: number;
      policyContextWindowTokens: number;
      thresholdTokens?: number;
      tokenSource: "estimate" | "provider_usage";
    };
    autoCompactThreshold?: number;
    compactReason?: CompactReason;
    initialPromptTooLongCause?: unknown;
    phase?: CompactPhase;
    sourceCommandId?: string;
    trigger?: CompactTrigger;
    model?: Model;
    activeEntries?: readonly RuntimeMessageEntry[];
    preserveFromMessageId?: MessageId;
  } = {},
): Promise<{
  displayText: string;
  entries: readonly RuntimeMessageEntry[];
  outcome: Extract<CompactAttemptOutcome, "compacted" | "skipped">;
  tokenCount: number;
}> {
  const trigger = options.trigger ?? CompactTrigger.Manual;
  const phase = options.phase ?? defaultCompactPhaseForTrigger(trigger);
  await this.runPreCompactHooks({
    compactTrigger: trigger,
    customInstructions,
    traceContext: turnTraceContext,
    ...(options.abortSignal ? { signal: options.abortSignal } : {}),
  });
  const compactTelemetry = this.agentTelemetry.compaction({
    trigger,
    phase,
    maxAttempts: AUTO_COMPACT_MAX_ATTEMPTS,
    modelMode: this.config.modelStreaming === "off" ? "non_streaming" : "streaming",
    policyContextWindowTokens: options.compactContextTelemetry?.policyContextWindowTokens,
    thresholdTokens: options.compactContextTelemetry?.thresholdTokens,
    tokenSource: options.compactContextTelemetry?.tokenSource,
    traceContext: turnTraceContext,
  });
  if (options.compactContextTelemetry) {
    // Auto is strategic decision-making; Reactive recovers the overflow path activeMessages; other triggers add no further projections.
    compactTelemetry.setInputTokens(options.compactContextTelemetry.inputTokens);
  }
  return compactTelemetry.run(async () => {
    try {
      const result = await compactActiveConversationImpl.call(
        this,
        customInstructions,
        turnTraceContext,
        events,
        options,
      );
      compactTelemetry.setOutputTokens(result.tokenCount);
      compactTelemetry.finishCompleted();
      if (result.outcome === "compacted") {
        await this.runPostCompactHooks({
          compactTrigger: trigger,
          messagesAfter: result.entries.length,
          traceContext: turnTraceContext,
        });
      }
      return result;
    } catch (error) {
      if (isTurnCancellationError(error, options.abortSignal)) {
        compactTelemetry.finishCancelled("abort_signal");
      } else {
        compactTelemetry.finishFailed("unhandled", "unknown", error);
      }
      throw error;
    }
  });
}

async function compactActiveConversationImpl(
  this: AgentRuntimeInternal,
  customInstructions: string | undefined,
  turnTraceContext: TraceContext,
  events: SessionEvent[],
  options: {
    abortSignal?: AbortSignal;
    compactContextTelemetry?: {
      inputTokens: number;
      policyContextWindowTokens: number;
      thresholdTokens?: number;
      tokenSource: "estimate" | "provider_usage";
    };
    autoCompactThreshold?: number;
    compactReason?: CompactReason;
    initialPromptTooLongCause?: unknown;
    phase?: CompactPhase;
    sourceCommandId?: string;
    trigger?: CompactTrigger;
    model?: Model;
    activeEntries?: readonly RuntimeMessageEntry[];
    preserveFromMessageId?: MessageId;
  } = {},
): Promise<{
  displayText: string;
  entries: readonly RuntimeMessageEntry[];
  outcome: Extract<CompactAttemptOutcome, "compacted" | "skipped">;
  tokenCount: number;
}> {
  throwIfTurnAborted(options.abortSignal);
  const trigger = options.trigger ?? CompactTrigger.Manual;
  const phase = options.phase ?? defaultCompactPhaseForTrigger(trigger);
  const compactReason = options.compactReason ?? defaultCompactReasonForTrigger(trigger);
  const compactModel = selectCompactionModel(
    this,
    options.model ??
      createRuntimeModel(this, {
        selection: this.getSessionModelSelection(),
      }),
  );
  // Active compact spans several awaits; keep this member as a short snapshot; it depends on RuntimeMessageEntry
  // The contract is unchanged: selection, provider render, and final replace each create their own copies
  // Do not modify, during compact, the activeEntries shared within entry/message/content.
  const activeEntries = [
    ...(options.activeEntries ?? this.messageHistory.borrowReadOnlyRuntimeEntries()),
  ];
  const useMidConversationSystem =
    this.config.midConversationSystem?.mode === "force" ||
    compactModel.properties.supportsMidConversationSystem;
  const upTo = options.preserveFromMessageId
    ? await selectUpToCompactEntries(this, activeEntries, options.preserveFromMessageId)
    : undefined;
  const initialSelection =
    upTo?.selection ??
    selectInitialCompactEntriesForActiveConversation({
      activeEntries,
      contextWindow: compactModel.properties.contextWindow,
      initialPromptTooLongCause: options.initialPromptTooLongCause,
      trigger,
      useMidConversationSystem,
      autoCompactThreshold: options.autoCompactThreshold,
    });
  const initialEntriesForSummary = initialSelection.entriesForSummary;
  const selection: ActiveCompactSelection = {
    currentSelection: initialSelection,
    preservedEntries: initialSelection.preservedEntries,
    entriesForSummary: initialEntriesForSummary,
    entriesToSummarize: getRuntimeEntriesToSummarize(initialEntriesForSummary),
    ...(upTo ? { upTo: upTo.persisted } : {}),
  };
  const preCompactTokenCount = estimateRuntimeEntryTokens(activeEntries, {
    useMidConversationSystem,
  });
  const maxAttempts = trigger === CompactTrigger.Auto ? AUTO_COMPACT_MAX_ATTEMPTS : 1;
  let attempt = 1;
  const compactTimeline: CompactTimelineContext = {
    operationId: `cmp_${crypto.randomUUID()}`,
    messageId: createMessageId(),
    partId: createPartId(),
    trigger,
    phase,
    compactReason,
    ...(options.sourceCommandId ? { sourceCommandId: options.sourceCommandId } : {}),
    startedAt: Date.now(),
    preCompactTokenCount,
  };

  if (!hasEnoughRuntimeEntriesToCompact(selection.entriesForSummary)) {
    const skippedPayload = this.buildCompactTimelinePayload(compactTimeline, {
      endedAt: Date.now(),
      replace: true,
      status: CompactTimelineStatus.Skipped,
    });
    // When the history is very short or very short,/compact is healthy no-op, It cannot be exposed to system failure.
    // The upper floor is fast tracker Only real recording boundary, It must be clearly returned skipped.
    await persistCompactTimelineEvent(
      this,
      SessionEventType.CompactCompleted,
      skippedPayload,
      turnTraceContext,
      events,
    );
    return {
      displayText: "Context is up to date; no compression needed",
      entries: activeEntries,
      outcome: "skipped",
      tokenCount: preCompactTokenCount,
    };
  }

  const compactStartedPayload = this.buildCompactTimelinePayload(compactTimeline, {
    ...(maxAttempts > 1 ? { attempt, maxAttempts } : {}),
    status: CompactTimelineStatus.Started,
  });
  await persistCompactTimelineEvent(
    this,
    SessionEventType.CompactStarted,
    compactStartedPayload,
    turnTraceContext,
    events,
  );
  while (true) {
    try {
      const lastSummarizedMessageId = this.latestConversationMessageId;
      const extensionSummary =
        isMainSessionTask(this) && !this.config.workflowActor
          ? await invokeExtensionCompactionProvider({
              entries: selection.entriesToSummarize,
              extensionPort: this.extensionPort,
              workspacePath: this.workspaceRoot,
              sessionId: this.sessionId,
              trigger,
              signal: options.abortSignal,
            })
          : undefined;
      throwIfTurnAborted(options.abortSignal);
      const formattedExtensionSummary = extensionSummary
        ? formatCompactSummary(extensionSummary.summary)
        : undefined;
      const usedExtensionSummary = Boolean(formattedExtensionSummary);
      let summaryTraceContext = usedExtensionSummary
        ? createChildTraceContext(turnTraceContext, {
            attributes: { querySource: "compact", summarySource: "extension" },
          })
        : turnTraceContext;
      let summary = formattedExtensionSummary ?? "";
      let providerPostCompactTokenCount: number | undefined;
      let modelResult: RuntimeModelTextResult | undefined;

      if (!usedExtensionSummary) {
        const generatedSummary = await requestActiveCompactSummary.call(this, {
          options, customInstructions, turnTraceContext, events, compactModel, activeEntries,
          trigger, useMidConversationSystem, selection, attempt, compactTimeline, preCompactTokenCount,
        });
        modelResult = generatedSummary.modelResult;
        summary = generatedSummary.summary;
        summaryTraceContext = generatedSummary.summaryTraceContext;
        providerPostCompactTokenCount = generatedSummary.providerPostCompactTokenCount;
      }
      return await commitActiveCompactSummary.call(this, {
        options, customInstructions, turnTraceContext, events, compactModel, activeEntries,
        trigger, useMidConversationSystem, selection, attempt, compactTimeline, preCompactTokenCount,
        summary, summaryTraceContext, modelResult, providerPostCompactTokenCount,
        maxAttempts, compactReason, phase, lastSummarizedMessageId,
        usedExtensionSummary,
      });
    } catch (error) {
      if (
        trigger === CompactTrigger.Auto &&
        attempt < maxAttempts &&
        !isTurnCancellationError(error, options.abortSignal) &&
        isAutoCompactRetryableError(error)
      ) {
        attempt += 1;
        const retryDelayMs = AUTO_COMPACT_RETRY_DELAY_MS * (attempt - 1);
        const retryPayload = this.buildCompactTimelinePayload(compactTimeline, {
          attempt,
          maxAttempts,
          retryAt: Date.now() + retryDelayMs,
          reason: compactFailureReasonFromError(error),
          status: CompactTimelineStatus.Retrying,
        });
        // Automatic compact The middle failure cannot be done in advance failed the horizon.
        // Here is the same operation The upward retrying, until the 3 It fails until the end of writing failed.
        await persistCompactTimelineEvent(
          this,
          SessionEventType.CompactStarted,
          retryPayload,
          turnTraceContext,
          events,
        );
        this.logger?.warn("Auto compact retrying", {
          ...traceContextToLogContext(turnTraceContext),
          attempt,
          errorMessage: error instanceof Error ? error.message : String(error),
          event: "compact.auto.retrying",
          maxAttempts,
          module: "core.runtime",
          timelineStatus: CompactTimelineStatus.Retrying,
        });
        // The wait is shown as a countdown; a cancelled turn does not sit through it.
        await waitUnlessAborted(retryDelayMs, options.abortSignal);
        selection.currentSelection = initialSelection;
        selection.preservedEntries = selection.currentSelection.preservedEntries;
        selection.entriesForSummary = initialEntriesForSummary;
        selection.entriesToSummarize = getRuntimeEntriesToSummarize(selection.entriesForSummary);
        continue;
      }
      await this.finishCompactTimelineFailure({
        abortSignal: options.abortSignal,
        attempt,
        error,
        events,
        maxAttempts: maxAttempts > 1 ? maxAttempts : undefined,
        timeline: compactTimeline,
        traceContext: turnTraceContext,
      });
      throw error;
    }
  }
}
function isAutoCompactRetryableError(error: unknown): boolean {
  return isCoreError(error) ? error.retryable : true;
}

/** "Summarize up to here" (specs/partial-compaction.md): the stored and runtime split at one message. */
async function selectUpToCompactEntries(
  runtime: AgentRuntimeInternal,
  activeEntries: readonly RuntimeMessageEntry[],
  messageId: MessageId,
) {
  const refuse = (message: string) =>
    createCoreError(CoreErrorType.InvalidInput, `Cannot summarize up to this message: ${message}`, { recoverable: true });
  if (!runtime.sessionStore) throw refuse("this session is not stored.");
  const persisted = await resolvePersistedCompactUpTo({
    sessionStore: runtime.sessionStore,
    sessionId: runtime.sessionId,
    messageId,
  });
  if (!persisted.ok) throw refuse(persisted.reason);
  const selection = selectCompactEntriesUpTo({
    entries: activeEntries,
    roundsAfter: persisted.value.roundsAfter,
    userMessagesFromTarget: persisted.value.userMessagesFromTarget,
  });
  if (!selection) throw refuse("the conversation in memory does not match the stored one; try again after the next turn.");
  return {
    selection,
    persisted: { preservedSegment: persisted.value.preservedSegment, keptMessageCount: persisted.value.keptMessageCount },
  };
}

function waitUnlessAborted(ms: number, signal: AbortSignal | undefined): Promise<void> {
  if (ms <= 0 || signal?.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const timer = setTimeout(done, ms);
    function done() {
      clearTimeout(timer);
      signal?.removeEventListener("abort", done);
      resolve();
    }
    signal?.addEventListener("abort", done, { once: true });
  });
}
