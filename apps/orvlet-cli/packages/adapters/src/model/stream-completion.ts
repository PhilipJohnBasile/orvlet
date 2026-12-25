import { providerPromptCacheProjection } from "./prompt-cache-attribution-row-1386.js";
import { takeCacheUsageReport, takeWireCacheControls } from "./provider-cache-controls-row-1500.js";
import { classifyModelFailure } from "./failure-classifier.js";
import {
  createEmptyContextExceededError,
  isZeroOutputModelCompletion,
  isSuspiciousStreamDiagnostics,
  logStreamDiagnostics,
} from "./runner-diagnostics.js";
import { canRetryEmptyCompletion, scheduleEmptyCompletionRetry } from "./empty-completion-retry.js";
import { recordStreamTextDebug } from "./runner-debug.js";
import { detectProviderBusinessFinishError } from "./provider-finish-business-error.js";
import { TerminalStreamChunkError, toAdapterError } from "./runner-retry.js";
import { publishModelStatus } from "./runner-status.js";
import type { AiSdkStreamTextResult, AiSdkStreamTextOptions } from "./runner-runtime.js";
import type { StreamAttemptContext } from "./stream-attempt-context.js";
import { compactStreamFailureContext } from "./stream-failure-policy.js";
import { statusPublishOptions } from "./stream-status.js";
import { resolveStreamProviderRequestId, resolveStreamResponseHeaders } from "./stream-values.js";

export async function completeStreamAttempt(
  context: StreamAttemptContext,
  streamResult: AiSdkStreamTextResult,
  options: AiSdkStreamTextOptions,
): Promise<boolean> {
  if (!context.emittedError) {
    // of nature EOF Post-synthetic business errors will pass TerminalStreamChunkError Directly from the outside catch;
    // compact The above text is empty in the ordinary main link, so it must be preserved in the synthesized site stream The stage.
    // First to identify provider business error, Think again generic empty; Otherwise the amount
    // HTTP 200 Air flow will be misunderstood as a re-tested temporary vacuum response.
    const hiddenProviderBusinessError = detectProviderBusinessFinishError({
      providerId: String(context.statusContext.providerId),
      providerKind: context.statusContext.providerKind,
      source:
        context.diagnostics.lastFinishChunk ??
        ({
          type: "finish",
          finishReason: context.diagnostics.finishReason,
          rawFinishReason: context.diagnostics.rawFinishReason,
        } satisfies Record<string, unknown>),
    });
    if (hiddenProviderBusinessError) {
      const failure = classifyModelFailure(
        hiddenProviderBusinessError,
        context.input.request.abortSignal,
      );
      throw new TerminalStreamChunkError(
        toAdapterError(hiddenProviderBusinessError, failure, context.statusContext, context.attempt, {
          ...compactStreamFailureContext(
            context.input.request.preserveProviderStreamBoundaries,
            "response_body",
          ),
          errorPhase: "stream",
        }),
      );
    }

    if (isSuspiciousStreamDiagnostics(context.diagnostics)) {
      // 403 JSON Business errors sometimes don’t AI SDK to throw out error chunk, The flow is empty completion ended by;
      // If not adapter The layer ends, core It will be misinformed.” Model returned no text...”.
      const streamEndedWithoutOutputError = detectProviderBusinessFinishError({
        providerId: String(context.statusContext.providerId),
        providerKind: context.statusContext.providerKind,
        source: context.diagnostics.lastErrorChunk ?? context.diagnostics.lastFinishChunk,
      });
      if (streamEndedWithoutOutputError) {
        const failure = classifyModelFailure(
          streamEndedWithoutOutputError,
          context.input.request.abortSignal,
        );
        throw new TerminalStreamChunkError(
          toAdapterError(streamEndedWithoutOutputError, failure, context.statusContext, context.attempt, {
            ...compactStreamFailureContext(
              context.input.request.preserveProviderStreamBoundaries,
              "response_body",
            ),
            errorPhase: "stream",
          }),
        );
      }

      const emptyContextExceededError = createEmptyContextExceededError({
        finishReason: context.diagnostics.finishReason,
        rawFinishReason: context.diagnostics.rawFinishReason,
        hasAssistantContent:
          context.diagnostics.textDeltaChars > 0 || context.diagnostics.hasReasoningContent,
        toolCallCount: context.toolCallAssembler.snapshotNormalizedToolCalls().length,
        usage: context.diagnostics.usage,
      });
      if (emptyContextExceededError) {
        throw emptyContextExceededError;
      }

      if (
        context.input.request.preserveProviderStreamBoundaries !== true &&
        isZeroOutputModelCompletion({
          finishReason: context.diagnostics.finishReason,
          rawFinishReason: context.diagnostics.rawFinishReason,
          reasoningLength: context.diagnostics.reasoningDeltaChars,
          textLength: context.diagnostics.textDeltaChars,
          toolCallCount: context.diagnostics.toolCallCount,
          usage: context.diagnostics.usage,
        }) &&
        canRetryEmptyCompletion({
          abortSignal: context.input.request.abortSignal,
          attempt: context.attempt,
          maxAttempts: context.input.retry.maxAttempts,
          retryCount: context.emptyCompletionRetryCount,
        })
      ) {
        const responseHeaders = await resolveStreamResponseHeaders(streamResult);
        const completedAt = Date.now();
        // finish flushes retry-safe prelude events to visible events; retry empty completions
        // before returning so Core does not treat the first empty attempt as completed.
        logStreamDiagnostics({
          attempt: context.attempt,
          diagnostics: context.diagnostics,
          durationMs: completedAt - context.startedAt,
          emittedError: context.emittedError,
          emittedEvent: context.emittedEvent,
          logger: context.input.logger,
          outboundHeaders: context.resolved.headers,
          statusContext: context.statusContext,
        });
        context.emptyCompletionRetryCount += 1;
        await scheduleEmptyCompletionRetry({
          abortSignal: context.input.request.abortSignal,
          admission: context.admission,
          attempt: context.attempt,
          completedAt,
          errorPhase: "stream",
          logger: context.input.logger,
          modelRequestAdmission: context.input.request.modelRequestAdmission,
          requestHeaders: context.requestHeaders,
          requestStatusSink: context.input.request.statusSink,
          responseHeaders,
          retry: context.input.retry,
          retryBudgetAttempt: context.retryBudgetAttempt,
          startedAt: context.startedAt,
          statusContext: context.statusContext,
          statusSink: context.input.statusSink,
          streamOutputCommitted: false,
        });
        return true;
      }
    }
  }

  logStreamDiagnostics({
    attempt: context.attempt,
    diagnostics: context.diagnostics,
    durationMs: Date.now() - context.startedAt,
    emittedError: context.emittedError,
    emittedEvent: context.emittedEvent,
    logger: context.input.logger,
    outboundHeaders: context.resolved.headers,
    statusContext: context.statusContext,
  });
  if (!context.emittedError) {
    const completedAt = Date.now();
    // The SDK settles `response` only when its stream reaches the end; after the runner ended the
    // request itself (or the transport then failed) it never settles, so it is not awaited.
    const responseHeaders = context.stoppedBeforeProviderEnd
      ? {}
      : await resolveStreamResponseHeaders(streamResult);
    const providerRequestId = context.stoppedBeforeProviderEnd
      ? undefined
      : await resolveStreamProviderRequestId(streamResult);
    await publishModelStatus(
      {
        ...context.statusContext,
        attempt: context.attempt,
        durationMs: completedAt - context.startedAt,
        requestHeaderCount: context.requestHeaderCount,
        requestHeaders: context.requestHeaders,
        responseHeaderCount: Object.keys(responseHeaders).length,
        responseHeaders,
        providerRequestId,
        finishReason: context.diagnostics.finishReason,
        usage: context.diagnostics.usage,
        timeToFirstProviderEventMs: context.timeToFirstProviderEventMs,
        timeToFirstContentMs: context.timeToFirstContentMs,
        timeToFirstTextMs: context.timeToFirstTextMs,
        streamMaxIdleMs: context.streamMaxIdleMs || undefined,
        streamStallCount: context.streamStallCount,
        streamOutputCommitted: context.streamOutputCommitted,
        admissionWaitMs: context.admissionWaitMs,
        streamCadence: context.streamCadence.summary(),
        timestamp: new Date(completedAt).toISOString(),
        cacheMissCause: context.input.request.abortSignal?.aborted ? undefined : context.input.promptCacheObserver?.observe({
          sessionId: context.statusContext.sessionId,
          querySource: context.statusContext.querySource,
          providerId: String(context.statusContext.providerId),
          providerKind: context.statusContext.providerKind,
          providerBaseUrl: context.resolved.baseURL,
          modelId: String(context.statusContext.modelId),
          startedAt: context.startedAt,
          ...providerPromptCacheProjection(options),
          usage: context.diagnostics.usage ?? {},
        }),
        cacheControls: takeWireCacheControls(context.statusContext.requestId),
        cacheUsageReport: takeCacheUsageReport(context.statusContext.requestId),
        type: "model_request_completed",
      },
      statusPublishOptions(context.input, context.admission),
    );
    context.terminalStatusPublished = true;
  }
  if (context.recordModelIO && options) {
    await recordStreamTextDebug({
      modelIoFullRetentionEnabled: context.input.modelIoFullRetentionEnabled,
      attempt: context.attempt,
      debugDir: context.input.debugDir,
      isDev: context.isDev,
      normalizedToolCalls: context.toolCallAssembler.snapshotNormalizedToolCalls(),
      options,
      recordModelIO: context.recordModelIO,
      request: context.attemptRequest,
      requestId: context.statusContext.requestId,
      resolved: context.resolved,
      result: streamResult,
      resultIncomplete: context.stoppedBeforeProviderEnd,
      startedAt: context.startedAt,
    });
  }
  return false;
}
