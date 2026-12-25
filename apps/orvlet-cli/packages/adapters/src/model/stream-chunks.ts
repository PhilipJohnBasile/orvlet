import type { TextStreamPart, ToolSet } from "ai";
import type { Logger, ModelStatusSink, ModelStreamEvent } from "@orvlet/contracts";
import { ModelFailureReason, ModelRetryReason } from "@orvlet/contracts";
import { classifyModelFailure, type ClassifiedModelFailure } from "./failure-classifier.js";
import { getResponseHeaders, unwrapRetryError } from "./failure-inspection.js";
import {
  createStreamDiagnostics,
  logIgnoredStreamChunk,
  recordStreamChunkDiagnostic,
} from "./runner-diagnostics.js";
import { sanitizeModelNetworkHeaders } from "./runner-network-headers.js";
import { type AttemptAdmission } from "./request-admission.js";
import { toModelStreamEvent } from "./runner-normalization.js";
import { detectProviderBusinessFinishError } from "./provider-finish-business-error.js";
import {
  logRetryDelayDecision,
  recordSharedAdmissionRetryCooldown,
  resolveScheduledRetryWait,
  sleep,
  TerminalStreamChunkError,
  toAdapterError,
} from "./runner-retry.js";
import { createStatusContext, publishModelStatus } from "./runner-status.js";
import { StreamingToolCallAssembler } from "./streaming-tool-call-assembler.js";
import type { ResolvedAiSdkModelRetryOptions } from "./retry-policy.js";
import type { AiSdkModelTextRequest, ResolvedAiSdkModel } from "./runner-runtime.js";
import { modelFailureStatusFields } from "./runner-failure-attribution.js";
import {
  applyStreamEventsToRetryBoundary,
  isRawProviderRetryBoundaryEvent,
  toProviderStreamBoundaryEvent,
  streamChunkResult,
} from "./stream-boundaries.js";
import { resolveStreamFailureDecision } from "./stream-failure-policy.js";
import { statusPublishOptions, publishRetryScheduledStatus } from "./stream-status.js";
import { yieldsRetryToModelFallback } from "./stream-values.js";

export async function handleStreamChunk(input: {
  /** Access this attempt: avoid the error blocks sleep Returned before. */
  admission: AttemptAdmission;
  attempt: number;
  chunk: TextStreamPart<ToolSet>;
  diagnostics: ReturnType<typeof createStreamDiagnostics>;
  emittedRetryBoundaryEvent: boolean;
  input: {
    logger?: Logger;
    request: AiSdkModelTextRequest;
    resolved: ResolvedAiSdkModel;
    retry: ResolvedAiSdkModelRetryOptions;
    statusSink?: ModelStatusSink;
  };
  pendingRetrySafeEvents: ModelStreamEvent[];
  repairThinkingSignatureRejection: (error: unknown) => boolean;
  extendRateLimitRetryBudget: () => number;
  retryBudgetAttempt: number;
  requestHeaderCount: number;
  requestHeaders: Record<string, string>;
  startedAt: number;
  statusContext: ReturnType<typeof createStatusContext>;
  toolCallAssembler: StreamingToolCallAssembler;
}): Promise<{
  emittedError: boolean;
  emittedEvent: boolean;
  emittedRetryBoundaryEvent: boolean;
  retryScheduled: boolean;
  terminalError?: TerminalStreamChunkError;
  visibleEvents: ModelStreamEvent[];
}> {
  recordStreamChunkDiagnostic(input.diagnostics, input.chunk);
  const providerEventObserved =
    input.input.request.preserveProviderStreamBoundaries === true &&
    isRawProviderRetryBoundaryEvent(input.chunk);
  const providerBoundaryEvent = input.input.request.preserveProviderStreamBoundaries
    ? toProviderStreamBoundaryEvent(input.chunk)
    : undefined;
  const emittedRetryBoundaryEvent = input.emittedRetryBoundaryEvent || providerEventObserved;
  const providerBusinessFinishError = detectProviderBusinessFinishError({
    providerId: String(input.statusContext.providerId),
    providerKind: input.statusContext.providerKind,
    source: input.chunk,
  });
  if (providerBusinessFinishError) {
    return handleStreamErrorEvent(
      { ...input, emittedRetryBoundaryEvent },
      providerBusinessFinishError,
    );
  }
  const normalized = toModelStreamEvent(input.chunk);
  // The step's extractor metadata (server timings, token confidence) joins the finish event; the
  // finish chunk's own fields win (specs/confidence-aware-handoff.md).
  const event =
    normalized?.type === "finish" && input.diagnostics.lastStepProviderMetadata
      ? { ...normalized, providerMetadata: { ...input.diagnostics.lastStepProviderMetadata, ...normalized.providerMetadata } }
      : normalized;
  if (event?.type === "error") {
    return handleStreamErrorEvent({ ...input, emittedRetryBoundaryEvent }, event.error);
  }
  if (!event) {
    if (providerEventObserved) {
      // raw provider event Only to end compact SSE retry; It does not belong to itself
      // View the original text; only projected response/block/stop The limits of the word, and immediately disclose the existing synthetic start.
      return applyStreamEventsToRetryBoundary({
        emittedRetryBoundaryEvent: input.emittedRetryBoundaryEvent,
        events: providerBoundaryEvent ? [providerBoundaryEvent] : [],
        pendingRetrySafeEvents: input.pendingRetrySafeEvents,
        providerEventObserved: true,
        preserveProviderStreamBoundaries: true,
      });
    }
    logIgnoredStreamChunk({
      attempt: input.attempt,
      chunk: input.chunk,
      logger: input.input.logger,
      statusContext: input.statusContext,
    });
    return streamChunkResult();
  }

  return applyStreamEventsToRetryBoundary({
    emittedRetryBoundaryEvent: input.emittedRetryBoundaryEvent,
    events: input.toolCallAssembler.handle(event),
    pendingRetrySafeEvents: input.pendingRetrySafeEvents,
    providerEventObserved,
    preserveProviderStreamBoundaries: input.input.request.preserveProviderStreamBoundaries,
  });
}

export async function handleStreamErrorEvent(
  input: Parameters<typeof handleStreamChunk>[0],
  error: unknown,
): Promise<Awaited<ReturnType<typeof handleStreamChunk>>> {
  const retryWithRepairedHistory =
    !input.emittedRetryBoundaryEvent && input.repairThinkingSignatureRejection(error);
  let statusContext = retryWithRepairedHistory
    ? {
        ...input.statusContext,
        maxAttempts:
          input.statusContext.maxAttempts === 0 ? 0 : input.statusContext.maxAttempts + 1,
      }
    : input.statusContext;
  const classified = classifyModelFailure(error, input.input.request.abortSignal);
  const failure: ClassifiedModelFailure = classified;
  const rawResponseHeaders = getResponseHeaders(unwrapRetryError(error));
  const responseHeaders = sanitizeModelNetworkHeaders(rawResponseHeaders);
  const failureDecision = resolveStreamFailureDecision({
    attempt: input.retryBudgetAttempt,
    emittedRetryBoundaryEvent: input.emittedRetryBoundaryEvent,
    error,
    failure,
    maxAttempts: input.input.retry.maxAttempts,
    modelFallbackAvailable: input.input.request.modelFallbackAvailable,
    preserveProviderStreamBoundaries: input.input.request.preserveProviderStreamBoundaries,
    providerId: String(input.statusContext.providerId),
    responseHeaders,
    providerRateLimitHeaders: rawResponseHeaders,
    retryBudget: input.input.request.modelRetryBudget,
    streamErrorChunkObserved: true,
  });
  if (retryWithRepairedHistory) {
    failureDecision.canRetry = true;
  } else if (
    yieldsRetryToModelFallback(input.input.request, failure, input.emittedRetryBoundaryEvent)
  ) {
    failureDecision.canRetry = false;
    failureDecision.requiresBudgetExtension = false;
    failureDecision.providerResetDelayMs = undefined;
  }
  if (failureDecision.canRetry && failureDecision.requiresBudgetExtension) {
    failureDecision.requiresBudgetExtension = false;
    statusContext = {
      ...statusContext,
      maxAttempts: input.extendRateLimitRetryBudget(),
    };
  }
  await publishModelStatus(
    {
      ...statusContext,
      attempt: input.attempt,
      durationMs: Date.now() - input.startedAt,
      message: failure.message,
      reason: failure.reason,
      requestHeaderCount: input.requestHeaderCount,
      requestHeaders: input.requestHeaders,
      responseHeaderCount: Object.keys(responseHeaders).length,
      responseHeaders,
      retryable: failureDecision.canRetry,
      statusCode: failure.statusCode,
      streamOutputCommitted: input.emittedRetryBoundaryEvent,
      ...modelFailureStatusFields(error, failure, "stream"),
      timestamp: new Date().toISOString(),
      type: "model_request_failed",
    },
    {
      ...statusPublishOptions(input.input, input.admission),
      failureError: unwrapRetryError(error),
    },
  );

  if (retryWithRepairedHistory) {
    await publishRetryScheduledStatus(
      input.input,
      statusContext,
      input.attempt,
      0,
      {
        ...failure,
        retryReason: ModelRetryReason.ReasoningSignatureRepair,
      },
      input.requestHeaders,
      responseHeaders,
      input.admission,
    );
    return streamChunkResult({
      emittedError: true,
      retryScheduled: true,
    });
  }

  if (!failureDecision.canRetry) {
    if (failure.reason === ModelFailureReason.RateLimited) {
      const sharedDelayMs = failureDecision.providerResetDelayMs ?? failure.retryAfterMs;
      if (sharedDelayMs !== undefined && sharedDelayMs > 0) {
        recordSharedAdmissionRetryCooldown({
          providerId: String(statusContext.providerId),
          modelId: String(statusContext.modelId),
          delayMs: sharedDelayMs,
        });
      }
    }
    logRetryDelayDecision({
      attempt: input.attempt,
      canRetry: failureDecision.canRetry,
      failure,
      logger: input.input.logger,
      responseHeaders,
      statusContext,
    });
    return streamChunkResult({
      emittedError: true,
      terminalError: new TerminalStreamChunkError(
        toAdapterError(error, failure, statusContext, input.attempt, {
          ...failureDecision.context,
          errorPhase: "stream",
        }),
      ),
    });
  }
  const { delayMs, admissionCooldownMs, backoffMs: loggedBackoffMs, scheduledFailure } =
    resolveScheduledRetryWait({
      admission: input.input.request.modelRequestAdmission,
      attempt: input.retryBudgetAttempt,
      failure,
      providerResetDelayMs: failureDecision.providerResetDelayMs,
      retry: input.input.retry,
      statusContext,
    });
  logRetryDelayDecision({
    admissionCooldownMs,
    attempt: input.attempt,
    backoffMs: loggedBackoffMs,
    canRetry: failureDecision.canRetry,
    delayMs,
    failure: scheduledFailure,
    logger: input.input.logger,
    responseHeaders,
    statusContext,
  });

  await publishRetryScheduledStatus(
    input.input,
    statusContext,
    input.attempt,
    delayMs,
    scheduledFailure,
    input.requestHeaders,
    responseHeaders,
    input.admission,
  );
  // No ticket during the escape: this time attempt ended here, the slot is given to others.
  input.admission.release();
  // Note: AI SDK can surface pre-output APICallError as an error chunk;
  // retry it here so protocol clients still receive the normal apiRetry status updates.
  try {
    await sleep(delayMs, input.input.request.abortSignal);
  } catch (sleepError) {
    const sleepFailure = classifyModelFailure(sleepError, input.input.request.abortSignal);
    // SSE error chunk in helper Inside waiting retry; Canceling when it happens iterator It still exists,
    // External level only iterator The judgment is misleading stream. Waiting for the real boundary connect The fact.
    throw toAdapterError(sleepError, sleepFailure, statusContext, input.attempt, {
      errorPhase: "connect",
    });
  }
  return streamChunkResult({
    emittedError: true,
    retryScheduled: true,
  });
}
