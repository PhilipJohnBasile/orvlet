import { scheduleGitStepCheckpoint } from "../helpers/git-step-checkpoint.js";
import { repositoryToolEpisode } from "../../tool/repository-episode.js";
import { reportDesignDeviations } from "../../design-outline/runtime.js";
import {
  CoreErrorType,
  traceContextToLogContext,
  TurnMachineImpl,
  type ToolCallId,
  type TraceContext,
  type ToolExecutionResult,
} from "../deps.js";
import {
  createStreamRecoveryAnchorId,
  emitStreamRecoveryAnchor,
  emitStreamingToolLedgerUpdate,
  isErrorForToolResult,
  isTurnCancellationError,
  modelContentForToolResult,
  stringifyToolResultOutput,
} from "../helpers/index.js";
import { persistToolResultMediaAttachments } from "../helpers/tool-result-media-persistence.js";
import type { AgentRuntimeInternal } from "../internal.js";
import { projectToolNameForNonEmptyBoundary } from "./tool-part-persistence.js";
import { persistToolModelStepFinish } from "./turn-step-finish.js";
import { completedToolPartMetadata, mcpToolPartMetadata } from "./tool-part-metadata.js";
import { drainInlineGuideForNextRequest } from "./turn-guide-drain.js";
import { handleToolCallAnomalyWarnings } from "./turn-tool-warnings.js";
import { type RegularTurnLoopState, recordCompletedToolBatch } from "./turn-loop-state.js";
import { recordToolUsageFromResult } from "./turn-tool-usage.js";
import { createRuntimeToolResultEntry } from "../../agent/message-history.js";
import { appendTurnRequestEntries, commitTurnRequestEntries } from "./turn-output-token-continuation.js";
import { estimateToolOutputTokens } from "../helpers/reanchor.js";
import { attachInheritedScopedRules } from "./inherited-scoped-rules.js";
import { attachNestedAgentsMd } from "./nested-agents-md.js";
import { startToolResultRuntimeHooks } from "./hooks-tool-results.js";
import { feedbackReportReminderEntry } from "./feedback-report-reminder.js";
import { toolReflectionEntry } from "./tool-reflection.js";
import type { ModelToolStepOptions, ModelToolStepProjection } from "./turn-tool-step-contracts.js";

export async function commitModelToolResults(
  this: AgentRuntimeInternal,
  state: RegularTurnLoopState,
  options: ModelToolStepOptions,
  projection: ModelToolStepProjection,
): Promise<"continue" | "break"> {
  const { streamedResultsById, toolCallById, toolParts, results } = projection;
  for (const toolResult of results) {
    const resultContent = toolResult.success
      ? modelContentForToolResult(toolResult)
      : (toolResult.error?.message ?? stringifyToolResultOutput(toolResult));
    state.turnMachine = new TurnMachineImpl(
      state.turnMachine.completeTool(toolResult.toolCallId as ToolCallId, {
        success: toolResult.success,
        content: resultContent,
      }),
    );
  }
  state.turnMachine = new TurnMachineImpl(state.turnMachine.aggregateResults());
  this.logger?.debug("Tools executed", {
    resultCount: results.length,
    results: results.map((r) => ({
      toolName: r.toolName,
      success: r.success,
      output: typeof r.output === "string" ? r.output.substring(0, 50) : "[object]",
    })),
  });

  this.logger?.debug("Injecting tool results", { resultCount: results.length });
  let deferredCheckpointCancellation: unknown;
  for (const result of results) {
    await recordToolUsageFromResult(this, result, options.modelTraceContext, toolParts.get(result.toolCallId)?.input);
    const content = stringifyToolResultOutput(result);
    state.toolOutputTokens = (state.toolOutputTokens ?? 0) + estimateToolOutputTokens(content);
    const isError = isErrorForToolResult(result);
    const projectedResultToolName = projectToolNameForNonEmptyBoundary(result.toolName);
    const persisted = toolParts.get(result.toolCallId);
    if (persisted) {
      const mediaPersistence = result.success
        ? await persistToolResultMediaAttachments({
            artifactStore: this.artifactStore,
            assistantMessageId: options.assistantMessageId,
            content: modelContentForToolResult(result),
            sessionId: this.sessionId,
            sessionStore: this.sessionStore,
            signal: state.turnAbortSignal,
            toolCallId: result.toolCallId,
            toolName: result.toolName,
            traceContext: options.modelTraceContext,
            turnId: state.turnId,
          })
        : undefined;
      await this.persistPart(
        {
          id: persisted.partID,
          sessionID: this.sessionId,
          messageID: options.assistantMessageId,
          type: "tool",
          callID: result.toolCallId,
          ...(persisted.blockIndex !== undefined ? { blockIndex: persisted.blockIndex } : {}),
          declarationIndex: persisted.declarationIndex,
          tool: projectedResultToolName.toolName,
          metadata: projectedResultToolName.metadata,
          state: result.success
            ? {
                status: "completed",
                input: persisted.input,
                output: content,
                title: projectedResultToolName.toolName,
                metadata: {
                  ...completedToolPartMetadata(result),
                  ...(mediaPersistence
                    ? { modelContentLayout: mediaPersistence.modelContentLayout }
                    : {}),
                },
                time: {
                  start: result.startedAt.getTime(),
                  end: result.completedAt.getTime(),
                },
                ...(mediaPersistence ? { attachments: mediaPersistence.attachments } : {}),
              }
            : {
                status: "error",
                input: persisted.input,
                error: result.error?.message ?? content,
                // state.error goes to the UI / logs, possibly more than the model actually received
                // modelContent is more comprehensive; only the additionally preserved string content is refreshed to restore it accurately.
                metadata: {
                  ...mcpToolPartMetadata(
                    this.registry.getMetadata(result.toolName)?.mcpPresentation,
                  ),
                  ...(typeof result.modelContent === "string"
                    ? { modelContent: result.modelContent }
                    : {}),
                  // A tool stopped by Stop is restored as Stopped, not Failed, after a restart
                  // (specs/stop.md "After a restart").
                  ...(result.error?.type === CoreErrorType.ToolCancelled ||
                  result.error?.code === "TOOL_CANCELLED"
                    ? { cancelled: true }
                    : {}),
                },
                time: {
                  start: result.startedAt.getTime(),
                  end: result.completedAt.getTime(),
                },
              },
        },
        options.modelTraceContext,
      );
    }
    this.logger?.debug("addToolResult", {
      toolCallId: result.toolCallId,
      toolName: result.toolName,
      success: result.success,
      contentLength: content.length,
    });
    const toolResultModelContent = modelContentForToolResult(result);
    const toolResultEntry = createRuntimeToolResultEntry(
      result.toolCallId,
      result.toolName,
      toolResultModelContent,
      isError,
      result.untrustedContent,
    );
    // A denial reason or review feedback is the user's own words (specs/context-rewind-tools.md).
    if (
      result.error?.type === CoreErrorType.PermissionDenied ||
      content.includes("[Artifact review]") ||
      JSON.stringify(toolResultModelContent).includes("[Artifact review]")
    ) {
      toolResultEntry.userFeedback = true;
    }
    commitTurnRequestEntries(this, state.turnRequestState, [toolResultEntry]);
    try {
      // checkpoint covers additional operations after tool result closure. Stop here if applicable.
      // To start, we must continue submitting all sibling tool results; reminders cannot be flushed early.
      await this.emitFileMutationCheckpoint({
        abortSignal: state.turnAbortSignal,
        events: state.events,
        messageId: state.userMessageId,
        result,
        toolMessageId: options.assistantMessageId,
        traceContext: options.modelTraceContext,
      });
    } catch (error) {
      if (!isTurnCancellationError(error, state.turnAbortSignal)) throw error;
      deferredCheckpointCancellation ??= error;
      continue;
    }
    const toolCall = toolCallById.get(result.toolCallId as ToolCallId);
    if (toolCall) {
      const resultPartId = persisted?.partID;
      const recoveryAnchorId = createStreamRecoveryAnchorId(
        options.assistantMessageId,
        result.toolCallId as ToolCallId,
      );
      await emitStreamRecoveryAnchor(this, state.events, options.modelTraceContext, {
        assistantMessageId: options.assistantMessageId,
        toolCallId: result.toolCallId as ToolCallId,
        toolName: projectedResultToolName.toolName,
        success: result.success,
        resultPartId,
        committedAt: result.completedAt,
      });
      await emitStreamingToolLedgerUpdate(this, state.events, options.modelTraceContext, {
        assistantMessageId: options.assistantMessageId,
        toolCall,
        status: "tool_result_committed",
        executionTiming: streamedResultsById.has(result.toolCallId as ToolCallId)
          ? "during_stream"
          : "end_of_stream",
        input: persisted?.input,
        startedAt: result.startedAt,
        committedAt: result.completedAt,
        resultPartId,
        recoveryAnchorId,
      });
    }
    await enqueueFollowUpUserInputFromToolResult.call(
      this,
      state,
      result,
      options.modelTraceContext,
    );
  }

  // Git step checkpoint after the batch (row 3408): shell edits and commits included. Not awaited here;
  // the next tool batch waits for it.
  scheduleGitStepCheckpoint(this, {
    kind: "step",
    userMessageId: String(state.userMessageId),
    toolMessageId: String(options.assistantMessageId),
  });
  if (deferredCheckpointCancellation) {
    throw deferredCheckpointCancellation;
  }

  // TaskCreated hooks (specs/hooks.md, "Runtime events"): observe only.
  startToolResultRuntimeHooks(this, results);
  // Inherited scoped rules (specs/config-inheritance.md), after every tool result of this step.
  attachInheritedScopedRules(this, state, results, toolCallById);
  // Nested AGENTS.md of folders the step touched (specs/project-knowledge.md).
  await attachNestedAgentsMd(this, state, results, toolCallById);
  // Design-first mode: deviations from the user's locked outline (specs/design-first-mode.md).
  await reportDesignDeviations(this, state, results);

  // FM #79 (#3430): notify per-model-step tool-batch observers with the authoritative turnId and
  // modelTurn before any stop-turn / episode-abort early exit so terminal batches are never dropped.
  if (this.config.onModelStepToolBatch) {
    await this.config.onModelStepToolBatch({
      turnId: state.turnId,
      modelTurn: state.modelStepCount,
      assistantMessageId: options.assistantMessageId,
      toolCalls: options.toolCalls,
      results,
    });
  }

  const stopTurnResult = results.find((result) => result.turnControl?.stopTurnAfterResult === true);
  const episodeStopped = repositoryToolEpisode(this.executor)?.state().aborted;
  if (stopTurnResult || episodeStopped) {
    await persistToolModelStepFinish(this, state, options);
    if (stopTurnResult?.turnControl?.reason === "automation_create_limit") {
      // The maximum error can only be cleared manually by the user; the error continues to the model.
      // Causes a model loop of List/Delete/Create, even when trying Bash; the current turn has only one text receipt.
      state.automationCreateLimitReached = true;
      recordCompletedToolBatch(state);
      this.logger?.info("Automation create limit switched turn to text-only response", {
        event: "automation.create_limit.text_only_continuation",
        module: "core.runtime",
        reason: stopTurnResult.turnControl.reason,
        status: "completed",
        toolCallId: stopTurnResult.toolCallId,
        toolName: stopTurnResult.toolName,
      });
      return "continue";
    }
    if (state.activeTurn) {
      await this.fallbackPendingGuidesToQueue({
        activeTurn: state.activeTurn,
        events: state.events,
        reasonCode: "guide.noToolBoundary",
        traceContext: state.turnTraceContext,
      });
    }
    this.logger?.info("Tool result requested turn stop", {
      event: "tool.turn_control.stop",
      module: "core.runtime",
      reason: episodeStopped ? "repository_episode_stopped" : stopTurnResult?.turnControl?.reason,
      status: "completed",
      toolCallId: stopTurnResult?.toolCallId,
      toolName: stopTurnResult?.toolName,
    });
    if (state.activeTurn) state.activeTurn.steerable = false;
    state.turnMachine = new TurnMachineImpl(
      state.turnMachine.complete(state.modelResponse, "success"),
    );
    return "break";
  }

  await handleToolCallAnomalyWarnings(this, state, {
    modelTraceContext: options.modelTraceContext,
    results,
    toolCalls: options.toolCalls,
  });
  const feedbackReminder = feedbackReportReminderEntry(state, results);
  if (feedbackReminder) appendTurnRequestEntries(state.turnRequestState, [feedbackReminder]);
  const reflection = this.config.toolReflection?.enabled === false ? undefined : toolReflectionEntry(state, results);
  if (reflection) commitTurnRequestEntries(this, state.turnRequestState, [reflection]);
  await persistToolModelStepFinish(this, state, options);
  await drainInlineGuideForNextRequest(this, state);
  recordCompletedToolBatch(state);
  this.logger?.debug("After inject, message count", {
    compactToolTurnsSinceLastCompact: state.compactTracking?.toolTurnsSinceCompact,
    count: this.messageHistory.getMessageCount(),
    reactiveCompactAttemptedInCurrentModelStep: state.reactiveCompactAttemptedInCurrentModelStep,
  });
  return "continue";
}

async function enqueueFollowUpUserInputFromToolResult(
  this: AgentRuntimeInternal,
  state: RegularTurnLoopState,
  result: ToolExecutionResult,
  traceContext: TraceContext,
): Promise<void> {
  const followUp = result.followUpUserInput;
  if (!followUp) return;

  const input = followUp.input.trim();
  if (!input) return;

  const steerResult = await this.steerTurn({
    delivery: "guide",
    expectedTurnId: state.activeTurn?.turnId,
    input,
    source: followUp.reasonSource,
    traceContext,
  });

  if (steerResult.kind === "queued") {
    this.logger?.debug("Queued follow-up user input from tool result", {
      ...traceContextToLogContext(traceContext),
      event: "tool.follow_up_user_input.queued",
      module: "core.runtime",
      pendingInputId: steerResult.pendingInputId,
      reasonSource: followUp.reasonSource,
      status: "waiting",
      toolCallId: result.toolCallId,
      toolName: result.toolName,
    });
    return;
  }

  // ExitPlanMode approval feedback must be promoted to a real user message;
  // If rejected, explain the active turn's abnormal status or that the over steer limit was reached; do not remain silent.
  this.logger?.warn("Failed to queue follow-up user input from tool result", {
    ...traceContextToLogContext(traceContext),
    activeTurnId: steerResult.activeTurnId,
    event: "tool.follow_up_user_input.rejected",
    module: "core.runtime",
    reason: steerResult.reason,
    reasonSource: followUp.reasonSource,
    status: "failed",
    toolCallId: result.toolCallId,
    toolName: result.toolName,
  });
}
