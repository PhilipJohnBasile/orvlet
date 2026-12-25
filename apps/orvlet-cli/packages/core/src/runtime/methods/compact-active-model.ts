import {
  CompactTrigger,
  SessionEventType,
  createChildTraceContext,
  traceContextToLogContext,
  buildCompactPrompt,
  getUsageTotalTokens,
  type Model,
} from "../deps.js";
import { resolveModelRequestSessionTypeFromTaskType } from "./model-request-session-type.js";
import {
  getRuntimeEntriesToSummarize,
  selectCompactEntriesAfterPromptTooLong,
  throwIfTurnAborted,
  isTurnCancellationError,
  isModelContextExceededError,
  isModelMediaTooLargeError,
  logMediaBudgetProjection,
  logMediaCapabilityProjection,
  truncateCompactSummaryRequestEntriesAfterPromptTooLong,
  projectCompactMediaForRetry,
  projectMessagesForModelMediaPolicy,
  logCompactMediaRetryProjection,
} from "../helpers/index.js";
import type { RuntimeModelTextResult } from "../types.js";
import type { AgentRuntimeInternal } from "../internal.js";
import {
  buildCompactSummaryRequestMessages,
  createCompactContextExceededFinishError,
  createCompactPromptTooLongError,
  formatCompactSummaryOrThrow,
} from "./compact-active-helpers.js";
import { runCompactSummaryModelRequest } from "./compact-summary-model-request.js";
import { autoCompactPolicyConfigFor } from "./compact-threshold.js";
import { createRefreshRuntimeHeadersBeforeModelAttempt, createReleaseEndpointLeaseAfterModelRequest } from "./model-runtime-headers.js";
import { recordModelUsageFact } from "./usage-observability.js";
import { filterTurnLocalRequestEntries } from "./turn-output-token-continuation.js";
import { getAutoCompactOutputReserveTokens } from "../../compact/policy.js";
import { needsBoundedCompactSummary, requestBoundedCompactSummary } from "./compact-bounded-summary.js";
import type { ActiveCompactModelInput, ActiveCompactSummary } from "./compact-active-contracts.js";

const COMPACT_TOOL_KEEP_MAX_COUNT = 100;

export async function requestActiveCompactSummary(this: AgentRuntimeInternal, input: ActiveCompactModelInput): Promise<ActiveCompactSummary> {
  const { options, customInstructions, turnTraceContext, events, compactModel, activeEntries, trigger, useMidConversationSystem, selection, attempt, compactTimeline, preCompactTokenCount } = input;
        const modelTraceContext = createChildTraceContext(turnTraceContext, {
          attributes: {
            model: `${compactModel.providerId}/${compactModel.modelId}`,
            querySource: "compact",
          },
        });
        const summaryTraceContext = modelTraceContext;
        // The task's "Compaction summary" template (specs/prompt-templates.md), not for workflow
        // actors or a custom system prompt.
        const compactPrompt = buildCompactPrompt(
          customInstructions,
          this.config.workflowActor || this.config.systemPrompt ? undefined : this.config.promptTemplates?.compaction,
        );
        if (needsBoundedCompactSummary(input, compactPrompt)) {
          return requestBoundedCompactSummary.call(this, input, compactPrompt, modelTraceContext);
        }
        // Bounded summaries use no tools and need no MCP startup.
        await this.initializeMcp(turnTraceContext);
        throwIfTurnAborted(options.abortSignal);
        const compactWindow = compactModel.properties.contextWindow;
        const isSmallCompactWindow =
          compactWindow !== undefined &&
          Number.isFinite(compactWindow) &&
          compactWindow > 0 &&
          compactWindow <= 16_384;
        const runtimeCompactTools = isSmallCompactWindow ? [] : this.getTools(compactModel);
        const compactTools =
          isSmallCompactWindow ||
          compactModel.toolCalling === "text" ||
          runtimeCompactTools.length > COMPACT_TOOL_KEEP_MAX_COUNT
            ? []
            : runtimeCompactTools;
        let result: RuntimeModelTextResult;
        let compactPromptTooLongAttempts = 0;
        let stripMediaForSummary = false;
        const reselectEntriesAfterPromptTooLong = (cause: unknown): boolean => {
          const reselected = selectCompactEntriesAfterPromptTooLong({
            currentGroupsPreserved: selection.currentSelection.groupsPreserved,
            entries: activeEntries,
            promptTooLongCause: cause,
            trigger,
            useMidConversationSystem,
          });
          if (!reselected) return false;

          compactPromptTooLongAttempts += 1;
          selection.currentSelection = reselected;
          selection.preservedEntries = reselected.preservedEntries;
          selection.entriesForSummary = reselected.entriesForSummary;
          selection.entriesToSummarize = getRuntimeEntriesToSummarize(selection.entriesForSummary);
          return true;
        };
        const truncateEntriesAfterPromptTooLong = (cause: unknown): boolean => {
          if (!canUseCompactSummaryTruncationFallback(trigger)) return false;

          const truncated = truncateCompactSummaryRequestEntriesAfterPromptTooLong({
            attempt: compactPromptTooLongAttempts,
            cause,
            entriesForSummary: selection.entriesForSummary,
            logger: this.logger,
            traceContext: modelTraceContext,
            useMidConversationSystem,
          });
          if (!truncated) return false;

          compactPromptTooLongAttempts += 1;
          selection.entriesForSummary = truncated;
          selection.entriesToSummarize = getRuntimeEntriesToSummarize(selection.entriesForSummary);
          return true;
        };

        while (true) {
          const requestMessages = buildCompactSummaryRequestMessages(
            selection.entriesForSummary,
            compactPrompt,
            { useMidConversationSystem },
          );
          const recordableEntries = filterTurnLocalRequestEntries(selection.entriesForSummary);
          const recordableRequestMessages =
            recordableEntries === selection.entriesForSummary
              ? requestMessages
              : buildCompactSummaryRequestMessages(recordableEntries, compactPrompt, {
                  useMidConversationSystem,
                });
          // Compact Only executed capability projection, Missing the Normal turn The shared gathering
          // Media budget; unified model media strategy, avoiding summary The request is beyond the global demand limit.
          const mediaPolicyProjection = projectMessagesForModelMediaPolicy(
            requestMessages,
            compactModel.properties.inputFormat,
          );
          logMediaCapabilityProjection(
            this.logger,
            modelTraceContext,
            mediaPolicyProjection.capabilityProjection,
            {
              event: "compact.request.media_capability_projection",
              message: "Compact request media capability projection",
              model: `${compactModel.providerId}/${compactModel.modelId}`,
            },
          );
          logMediaBudgetProjection(
            this.logger,
            modelTraceContext,
            mediaPolicyProjection.mediaBudgetProjection,
            {
              event: "compact.request.media_projection",
              message: "Compact request media budget projection",
            },
          );
          let projectedRequestMessages = mediaPolicyProjection.messages;
          let projectedRecordableMessages =
            recordableRequestMessages === requestMessages
              ? projectedRequestMessages
              : projectMessagesForModelMediaPolicy(
                  recordableRequestMessages,
                  compactModel.properties.inputFormat,
                ).messages;
          if (stripMediaForSummary) {
            // Repeated General media budget Documents are polluted summary of provider-visible The content.
            const mediaProjection = projectCompactMediaForRetry(projectedRequestMessages);
            projectedRequestMessages = mediaProjection.messages;
            projectedRecordableMessages =
              recordableRequestMessages === requestMessages
                ? projectedRequestMessages
                : projectCompactMediaForRetry(projectedRecordableMessages).messages;
            logCompactMediaRetryProjection(this.logger, modelTraceContext, mediaProjection);
          }

          const modelRequestEvent = this.createEvent(
            SessionEventType.ModelRequest,
            {
              // The incident included Continue The actual number of requests, resulting in query-local Tip into the persistence trajectory.
              // and v0.16.6 Compatibility: Events recording after filtering projections, below provider The request is still used in full.
              messages: projectedRecordableMessages,
              providerId: String(compactModel.providerId),
              modelId: String(compactModel.modelId),
              querySource: "compact",
              toolCount: compactTools.length,
              compactPromptTooLongRetry: compactPromptTooLongAttempts,
            },
            modelTraceContext,
          );
          await this.appendEvent(modelRequestEvent, modelTraceContext);
          events.push(modelRequestEvent);
          const modelStartedAt = Date.now();
          const networkEventStartIndex = events.length;
          const compactSummaryMaxOutputTokens = resolveCompactSummaryMaxOutputTokens(this, compactModel);
          const compactModelRequest = {
            abortSignal: options.abortSignal,
            maxOutputTokens: compactSummaryMaxOutputTokens,
            messages: projectedRequestMessages,
            metadata: traceContextToLogContext(modelTraceContext),
            modelRequestSessionType: resolveModelRequestSessionTypeFromTaskType(this.config.taskType),
            modelCall: {
              attributes: {
                compactionOuterAttempt: attempt,
                compactionTrigger: trigger,
              },
              operation: "context_compaction" as const,
              operationId: compactTimeline.operationId,
            },
            statusSink: this.createModelStatusSink(modelTraceContext, events),
            // compact The first real provider event ended SSE retry Qualifications; Hidden partial in
            // content block can be dismissed before submission HTTP fallback, block end It is then forbidden any reinstallation.
            preserveProviderStreamBoundaries: true,
            traceContext: modelTraceContext,
            tools: compactTools,
            refreshRuntimeHeadersBeforeAttempt: createRefreshRuntimeHeadersBeforeModelAttempt(this, {
              abortSignal: options.abortSignal,
              model: compactModel,
              traceContext: modelTraceContext,
            }),
            releaseEndpointLease: createReleaseEndpointLeaseAfterModelRequest(this, { traceContext: modelTraceContext }),
          };

          try {
            result = await runCompactSummaryModelRequest({
              logger: this.logger,
              model: compactModel,
              request: compactModelRequest,
            });
            this.config.onCompactModelCompletion?.(result.usage);
            throwIfTurnAborted(options.abortSignal);
          } catch (error) {
            await recordModelUsageFact(this, {
              attemptIndex: compactPromptTooLongAttempts,
              error,
              events,
              model: compactModel,
              networkEventStartIndex,
              querySource: "compact",
              startedAt: modelStartedAt,
              status: isTurnCancellationError(error, options.abortSignal) ? "cancelled" : "error",
              traceContext: modelTraceContext,
            });
            if (isTurnCancellationError(error, options.abortSignal)) {
              throw error;
            }
            if (isModelMediaTooLargeError(error) && !stripMediaForSummary) {
              stripMediaForSummary = true;
              this.logger?.info(
                "Compact summary hit media-size error; retrying with stripped media",
                {
                  ...traceContextToLogContext(modelTraceContext),
                  errorMessage: error instanceof Error ? error.message : String(error),
                  event: "compact.request.media_too_large.retry",
                  module: "core.runtime",
                },
              );
              continue;
            }
            if (isModelContextExceededError(error)) {
              if (reselectEntriesAfterPromptTooLong(error)) continue;
              if (truncateEntriesAfterPromptTooLong(error)) continue;
              throw createCompactPromptTooLongError({
                attempt: compactPromptTooLongAttempts,
                cause: error,
                preCompactTokenCount,
              });
            }
            throw error;
          }

          await recordModelUsageFact(this, {
            attemptIndex: compactPromptTooLongAttempts,
            events,
            model: compactModel,
            networkEventStartIndex,
            querySource: "compact",
            result,
            startedAt: modelStartedAt,
            status: "completed",
            toolCallCount: this.extractToolCallsFromResult(result).length,
            traceContext: modelTraceContext,
          });
          const contextError = createCompactContextExceededFinishError(result);
          if (contextError) {
            // compact summary It may also be finishReason Go back to the window instead of throw;
            // You have to enter the same set first recent preserve Re-election of logic and avoid finishReason The path is down.
            if (reselectEntriesAfterPromptTooLong(contextError)) continue;
            if (truncateEntriesAfterPromptTooLong(contextError)) continue;
            throw createCompactPromptTooLongError({
              attempt: compactPromptTooLongAttempts,
              cause: contextError,
              preCompactTokenCount,
            });
          }
          break;
        }

        return {
          modelResult: result,
          summary: formatCompactSummaryOrThrow(this, result),
          providerPostCompactTokenCount: getUsageTotalTokens(result.usage),
          summaryTraceContext,
        };
}
function canUseCompactSummaryTruncationFallback(trigger: CompactTrigger): boolean {
  return trigger !== CompactTrigger.Auto && trigger !== CompactTrigger.Reactive;
}

const MAX_SUMMARY_REASONING_HEADROOM_TOKENS = 16_000;
const INACTIVE_REASONING_VALUES = new Set(["", "none", "disabled", "off", "false"]);

/**
 * Computes the dynamic maxOutputTokens budget for a compaction summary request using
 * `getAutoCompactOutputReserveTokens` (scaling with context window and active reasoning headroom,
 * while strictly preserving Orvlet's `<= 16K` / `<= 32K` small-window limits).
 */
export function resolveCompactSummaryMaxOutputTokens(
  runtime: Pick<AgentRuntimeInternal, "config">,
  model: Model,
): number {
  const policyConfig = autoCompactPolicyConfigFor(runtime as AgentRuntimeInternal, model);
  const reasoning = resolveCompactSummaryReasoningBudget(model);
  return getAutoCompactOutputReserveTokens({
    ...policyConfig,
    ...(reasoning.reasoningActive ? { reasoningActive: true } : {}),
    ...(reasoning.reasoningHeadroomTokens !== undefined
      ? { reasoningHeadroomTokens: reasoning.reasoningHeadroomTokens }
      : {}),
  });
}

function resolveCompactSummaryReasoningBudget(model: Model): {
  reasoningActive: boolean;
  reasoningHeadroomTokens?: number;
} {
  const options = model.options as Record<string, unknown> | undefined;
  if (!options) return { reasoningActive: false };

  const explicitBudget = readPositiveInt(
    options.thinkingBudgetTokens ?? options.reasoningBudgetTokens,
  );
  if (explicitBudget !== undefined) {
    return {
      reasoningActive: true,
      reasoningHeadroomTokens: Math.min(explicitBudget, MAX_SUMMARY_REASONING_HEADROOM_TOKENS),
    };
  }

  for (const key of ["reasoningLevel", "reasoningEffort", "thinkingEffort"] as const) {
    const raw = options[key];
    if (typeof raw === "string" && !INACTIVE_REASONING_VALUES.has(raw.trim().toLowerCase())) {
      return { reasoningActive: true };
    }
  }
  for (const key of ["thinking", "reasoning"] as const) {
    const raw = options[key];
    if (raw === true) return { reasoningActive: true };
    if (typeof raw === "string" && !INACTIVE_REASONING_VALUES.has(raw.trim().toLowerCase())) {
      return { reasoningActive: true };
    }
  }
  return { reasoningActive: false };
}

function readPositiveInt(value: unknown): number | undefined {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) return undefined;
  return Math.floor(value);
}
