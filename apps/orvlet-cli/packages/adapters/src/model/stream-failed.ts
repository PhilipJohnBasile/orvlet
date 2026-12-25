import {
  ModelErrorCode,
  ModelFailureReason as ModelFailureReasonValue,
  ModelProtocolError,
  ModelRetryReason,
} from "@orvlet/contracts";
import { classifyModelFailure, type ClassifiedModelFailure } from "./failure-classifier.js";
import { getResponseHeaders, unwrapRetryError } from "./failure-inspection.js";
import { logStreamFailureDiagnostics } from "./runner-diagnostics.js";
import { recordStreamTextDebug } from "./runner-debug.js";
import { sanitizeModelNetworkHeaders } from "./runner-network-headers.js";
import {
  logRetryDelayDecision,
  recordSharedAdmissionRetryCooldown,
  resolveScheduledRetryWait,
  sleep,
  TerminalStreamChunkError,
  toAdapterError,
} from "./runner-retry.js";
import { publishModelStatus } from "./runner-status.js";
import { RuntimeHeadersRefreshError } from "./runner-runtime-headers.js";
import { modelFailureStatusFields, readModelFailureErrorPhase } from "./runner-failure-attribution.js";
import type { StreamAttemptContext } from "./stream-attempt-context.js";
import { resolveStreamFailureDecision } from "./stream-failure-policy.js";
import { statusPublishOptions, publishRetryScheduledStatus } from "./stream-status.js";
import { yieldsRetryToModelFallback } from "./stream-values.js";

export async function failStreamAttempt(context: StreamAttemptContext, error: unknown): Promise<void> {
  context.attemptFailed = true;
  if (context.recordModelIO && context.options) {
    await recordStreamTextDebug({
      modelIoFullRetentionEnabled: context.input.modelIoFullRetentionEnabled,
      attempt: context.attempt,
      debugDir: context.input.debugDir,
      error,
      isDev: context.isDev,
      normalizedToolCalls: context.toolCallAssembler.snapshotNormalizedToolCalls(),
      options: context.options,
      recordModelIO: context.recordModelIO,
      request: context.attemptRequest,
      requestId: context.statusContext.requestId,
      resolved: context.resolved,
      result: context.result,
      startedAt: context.startedAt,
    });
  }
  if (error instanceof TerminalStreamChunkError) {
    context.awaitIteratorClose = true;
    throw error.adapterError;
  }
  if (
    error instanceof ModelProtocolError &&
    error.code === ModelErrorCode.ModelRequestAuthMissing
  ) {
    // stream in attempt try Internal analysis requests for identification, in the past will type the network before
    // Recognition failure errors are reintegrated into a failure of the general request; generate The original agreement errors are kept directly.
    throw error;
  }

  const completedAt = Date.now();
  const retryWithRepairedHistory =
    !context.emittedRetryBoundaryEvent && context.repairThinkingSignatureRejection(error);
  if (retryWithRepairedHistory) {
    context.statusContext = {
      ...context.statusContext,
      maxAttempts: context.statusMaxAttempts(1 + context.rateLimitRetryExtensions),
    };
  }
  const classified = classifyModelFailure(error, context.input.request.abortSignal);
  if (error instanceof RuntimeHeadersRefreshError) {
    classified.message = error.message;
    classified.retryable = false;
  }
  const failure: ClassifiedModelFailure = classified;
  const errorPhase =
    readModelFailureErrorPhase(error) ?? (context.streamIterator === undefined ? "prepare" : "stream");
  context.awaitIteratorClose = failure.reason !== ModelFailureReasonValue.Cancelled;
  const rawResponseHeaders = getResponseHeaders(unwrapRetryError(error));
  const responseHeaders = sanitizeModelNetworkHeaders(rawResponseHeaders);
  const failureDecision = resolveStreamFailureDecision({
    attempt: context.retryBudgetAttempt,
    emittedRetryBoundaryEvent: context.emittedRetryBoundaryEvent,
    error,
    failure,
    maxAttempts: context.input.retry.maxAttempts,
    modelFallbackAvailable: context.input.request.modelFallbackAvailable,
    preserveProviderStreamBoundaries: context.input.request.preserveProviderStreamBoundaries,
    providerId: String(context.statusContext.providerId),
    responseHeaders,
    providerRateLimitHeaders: rawResponseHeaders,
    retryBudget: context.retryBudget,
    streamIteratorCreated: context.streamIterator !== undefined,
    streamErrorChunkObserved: Boolean(
      context.diagnostics.lastErrorChunk || context.diagnostics.lastFinishChunk,
    ),
  });
  if (retryWithRepairedHistory) {
    failureDecision.canRetry = true;
  } else if (
    yieldsRetryToModelFallback(
      context.input.request,
      failure,
      context.emittedRetryBoundaryEvent || context.streamOutputCommitted,
    )
  ) {
    failureDecision.canRetry = false;
    failureDecision.requiresBudgetExtension = false;
    failureDecision.providerResetDelayMs = undefined;
  }
  if (failureDecision.canRetry && failureDecision.requiresBudgetExtension) {
    failureDecision.requiresBudgetExtension = false;
    context.statusContext = {
      ...context.statusContext,
      maxAttempts: context.extendRateLimitRetryBudget(),
    };
  }

  logStreamFailureDiagnostics({
    attempt: context.attempt,
    canRetry: failureDecision.canRetry,
    diagnostics: context.diagnostics,
    durationMs: completedAt - context.startedAt,
    emittedError: context.emittedError,
    emittedEvent: context.emittedEvent,
    emittedRetryBoundaryEvent: context.emittedRetryBoundaryEvent,
    error,
    failure,
    logger: context.input.logger,
    statusContext: context.statusContext,
  });
  await publishModelStatus(
    {
      ...context.statusContext,
      attempt: context.attempt,
      durationMs: completedAt - context.startedAt,
      message: failure.message,
      reason: failure.reason,
      requestHeaderCount: context.requestHeaderCount,
      requestHeaders: context.requestHeaders,
      responseHeaderCount: Object.keys(responseHeaders).length,
      responseHeaders,
      retryable: failureDecision.canRetry,
      statusCode: failure.statusCode,
      streamOutputCommitted: context.streamOutputCommitted,
      ...modelFailureStatusFields(error, failure, errorPhase),
      timestamp: new Date(completedAt).toISOString(),
      type: "model_request_failed",
    },
    {
      ...statusPublishOptions(context.input, context.admission),
      failureError: unwrapRetryError(error),
    },
  );
  context.terminalStatusPublished = true;

  if (retryWithRepairedHistory) {
    await publishRetryScheduledStatus(
      context.input,
      context.statusContext,
      context.attempt,
      0,
      {
        ...failure,
        retryReason: ModelRetryReason.ReasoningSignatureRepair,
      },
      context.requestHeaders,
      responseHeaders,
      context.admission,
    );
    return;
  }

  if (!failureDecision.canRetry) {
    if (failure.reason === ModelFailureReasonValue.RateLimited) {
      const sharedDelayMs = failureDecision.providerResetDelayMs ?? failure.retryAfterMs;
      if (sharedDelayMs !== undefined && sharedDelayMs > 0) {
        recordSharedAdmissionRetryCooldown({
          providerId: String(context.statusContext.providerId),
          modelId: String(context.statusContext.modelId),
          delayMs: sharedDelayMs,
        });
      }
    }
    logRetryDelayDecision({
      attempt: context.attempt,
      canRetry: failureDecision.canRetry,
      failure,
      logger: context.input.logger,
      responseHeaders,
      statusContext: context.statusContext,
    });
    throw toAdapterError(error, failure, context.statusContext, context.attempt, {
      ...failureDecision.context,
      errorPhase,
    });
  }
  const { delayMs, admissionCooldownMs, backoffMs: loggedBackoffMs, scheduledFailure } =
    resolveScheduledRetryWait({
      admission: context.input.request.modelRequestAdmission,
      attempt: context.retryBudgetAttempt,
      failure,
      providerResetDelayMs: failureDecision.providerResetDelayMs,
      retry: context.input.retry,
      statusContext: context.statusContext,
    });
  logRetryDelayDecision({
    admissionCooldownMs,
    attempt: context.attempt,
    backoffMs: loggedBackoffMs,
    canRetry: failureDecision.canRetry,
    delayMs,
    failure: scheduledFailure,
    logger: context.input.logger,
    responseHeaders,
    statusContext: context.statusContext,
  });

  await publishRetryScheduledStatus(
    context.input,
    context.statusContext,
    context.attempt,
    delayMs,
    scheduledFailure,
    context.requestHeaders,
    responseHeaders,
    context.admission,
  );
  // No ticket during the time of evasion: the slot place is given to others, try again access.
  context.admission.release();
  try {
    await sleep(delayMs, context.input.request.abortSignal);
  } catch (sleepError) {
    const sleepFailure = classifyModelFailure(sleepError, context.input.request.abortSignal);
    await publishModelStatus(
      {
        ...context.statusContext,
        attempt: context.attempt,
        durationMs: Date.now() - context.startedAt,
        message: sleepFailure.message,
        reason: sleepFailure.reason,
        requestHeaderCount: context.requestHeaderCount,
        requestHeaders: context.requestHeaders,
        retryable: false,
        statusCode: sleepFailure.statusCode,
        streamOutputCommitted: context.streamOutputCommitted,
        ...modelFailureStatusFields(sleepError, sleepFailure, "connect"),
        timestamp: new Date().toISOString(),
        type: "model_request_failed",
      },
      {
        // The bills for the period of evasion have been returned: this cancellation does not belong to any attempt and does not transfer the bills.
        ...statusPublishOptions(context.input),
        failureError: unwrapRetryError(sleepError),
      },
    );
    context.terminalStatusPublished = true;
    throw toAdapterError(sleepError, sleepFailure, context.statusContext, context.attempt, {
      errorPhase: "connect",
    });
  }
}
