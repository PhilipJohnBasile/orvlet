import type { ModelTextResult } from "@orvlet/contracts";
import { ModelErrorCode, ModelFailureReason, ModelProtocolError, ModelRetryBudget, ModelRetryReason, ModelTransportKind as ModelTransportKindValue } from "@orvlet/contracts";
import { classifyModelFailure, inspectProviderFailure } from "./failure-classifier.js";
import type { ClassifiedModelFailure } from "./failure-classifier.js";
import { getResponseHeaders, unwrapRetryError } from "./failure-inspection.js";
import { AiSdkModelAdapterError } from "./errors.js";
import { createModelCredentialOutputBoundary } from "./model-credential-output.js";
import { createGenerateTextOptions } from "./runner-options.js";
import { isDevelopmentModelIOEnv, shouldRecordModelIO } from "./runner-debug.js";
import {
  createEmptyContextExceededError,
  isZeroOutputModelCompletion,
  logGenerateTextDiagnostics,
} from "./runner-diagnostics.js";
import { sanitizeModelNetworkHeaders } from "./runner-network-headers.js";
import { canRetryEmptyCompletion, scheduleEmptyCompletionRetry } from "./empty-completion-retry.js";
import {
  logRetryDelayDecision,
  providerRateLimitResetDelayMs,
  recordSharedAdmissionRetryCooldown,
  resolveScheduledRetryWait,
  sleep,
  toAdapterError,
} from "./runner-retry.js";
import { admissionWaitPublishers, createAttemptStatusContext, createStatusContext, publishModelStatus } from "./runner-status.js";
import { resolveModelForAttempt, RuntimeHeadersRefreshError } from "./runner-runtime-headers.js";
import { retryAllowedByFailurePolicy } from "./workflow-model-failure-policy.js";
import { modelFailureStatusFields } from "./runner-failure-attribution.js";
import {
  repairReasoningHistoryAfterSignatureRejection,
  thinkingSignatureRejectionEvidence,
} from "./reasoning-history-normalization.js";
import { admitAttempt, type AttemptAdmission } from "./request-admission.js";
import { runWithModelAttemptRequestId } from "./stream-cadence.js";
import { retryAttemptLoopContinues, retryBudgetAllows, retryBudgetMaxAttempts } from "./retry-budget.js";
import type { GenerateTextInput } from "./generate-types.js";
import { projectGenerateCompletion, observeGenerateCompletion, observeGenerateFailure } from "./generate-observation.js";
import { statusPublishOptions, publishRetryScheduledStatus } from "./generate-status.js";
import { waitForGenerateTextOrAbort } from "./generate-result.js";

export async function runGenerateTextAttempts(
  input: GenerateTextInput,
  output: ReturnType<typeof createModelCredentialOutputBoundary>,
): Promise<ModelTextResult> {
  // Retry budget note: workflow actor requests are unbounded,
  // it only relaxes the immediate-failure abandonment condition; in the event state, maxAttempts 0 means no limit.
  const retryBudget = input.request.modelRetryBudget;
  const statusMaxAttempts = (extraAttempts: number): number =>
    retryBudgetMaxAttempts(retryBudget, input.retry.maxAttempts + extraAttempts);
  const baseStatusContext = createStatusContext({
    maxAttempts: statusMaxAttempts(0),
    request: input.request,
    resolved: input.resolved,
    transport: ModelTransportKindValue.Http,
  });
  const recordModelIO =
    input.request.metadata?.skipTranscript !== true && shouldRecordModelIO(input.env);
  const isDev = isDevelopmentModelIOEnv(input.env);
  let requestMessages = input.request.messages;
  let signatureRepairAttempted = false;
  let rateLimitRetryExtensions = 0;
  let emptyCompletionRetryCount = 0;

  for (
    let attempt = 1;
    retryAttemptLoopContinues(
      retryBudget,
      attempt,
      input.retry.maxAttempts + Number(signatureRepairAttempted) + rateLimitRetryExtensions,
    );
    attempt += 1
  ) {
    const retryBudgetAttempt =
      attempt - Number(signatureRepairAttempted);
    const attemptRequest = { ...input.request, messages: requestMessages };
    const startedAt = Date.now();
    let resolved = input.resolved;
    let statusContext = createAttemptStatusContext(
      {
        ...baseStatusContext,
        maxAttempts: statusMaxAttempts(Number(signatureRepairAttempted) + rateLimitRetryExtensions),
      },
      attempt,
    );
    let options: ReturnType<typeof createGenerateTextOptions> | undefined;
    let requestInvocationCompleted = false;
    let requestHeaders: Record<string, string> = {};
    let requestHeaderCount = 0;

    // Process-level access: each attempt sends a pre-time slot,
    // Returns at the end of this attempt (successful / failed / throwing) finally; escape sleeps before returning (which is expected)
    // cancel → same path as a canceled sleep: note the connect-stage cancellation failure and rethrow it.
    let admission: AttemptAdmission;
    try {
      admission = await admitAttempt({
        admission: input.request.modelRequestAdmission,
        model: { providerId: String(resolved.providerId), modelId: String(resolved.modelId) },
        signal: input.request.abortSignal,
        ...admissionWaitPublishers(statusContext, attempt, statusPublishOptions(input)),
      });
    } catch (admitError) {
      const admitFailure = classifyModelFailure(admitError, input.request.abortSignal);
      await publishModelStatus(
        {
          ...statusContext,
          attempt,
          message: admitFailure.message,
          reason: admitFailure.reason,
          requestHeaderCount,
          requestHeaders,
          retryable: false,
          statusCode: admitFailure.statusCode,
          ...modelFailureStatusFields(admitError, admitFailure, "connect"),
          timestamp: new Date().toISOString(),
          type: "model_request_failed",
        },
        {
          ...statusPublishOptions(input),
          failureError: unwrapRetryError(admitError),
        },
      );
      throw toAdapterError(admitError, admitFailure, statusContext, attempt, {
        errorPhase: "connect",
      });
    }

    try {
      resolved = await resolveModelForAttempt({
        attempt,
        request: attemptRequest,
        resolveModel: input.resolveModel,
      });
      output.remember(resolved.redactCredentialDiagnostics);
      options = createGenerateTextOptions({
        env: input.env,
        includeModelIO: recordModelIO,
        request: attemptRequest,
        resolved,
        statusContext,
      });
      requestHeaders = sanitizeModelNetworkHeaders(options.headers);
      requestHeaderCount = Object.keys(requestHeaders).length;
      await publishModelStatus(
        {
          ...statusContext,
          attempt,
          requestHeaderCount,
          requestHeaders,
          timestamp: new Date(startedAt).toISOString(),
          type: "model_request_started",
        },
        statusPublishOptions(input, admission),
      );

      // Some providers/fetch implementations accept AbortSignal but do not settle in time
      // generateText promise, causing the runtime to already stop, while the verifier must wait for its natural return.
      // adapter's local termination contract boundary: once the signal aborts it rejects immediately, and the late provider result is simply abandoned.
      const generateOptions = options;
      const pendingResult = runWithModelAttemptRequestId(statusContext.requestId, () =>
        input.runtime.generateText(generateOptions),
      );
      // options succeeding does not mean the runtime request was accepted; sync setup exceptions are thrown directly from the call site.
      // only generateText calls back the pending promise after entering the response boundary, to avoid the local setup recording the provider.
      requestInvocationCompleted = true;
      const result = await waitForGenerateTextOrAbort(pendingResult, input.request.abortSignal);
      const completion = projectGenerateCompletion(input.request, resolved, result, input.logger);
      const { responseHeaders, usage, toolCalls, toolResults, sources, text, textBlocks, reasoning, reasoningLength } = completion;
      const rawFinishReason = (result as { rawFinishReason?: unknown }).rawFinishReason ?? (result.providerMetadata as Record<string, unknown> | undefined)?.rawFinishReason;
      const contextError = createEmptyContextExceededError({
        finishReason: result.finishReason, rawFinishReason, toolCallCount: toolCalls?.length ?? 0, usage,
        hasAssistantContent: text.length > 0 || (reasoning ?? []).some((b) => b.text.length > 0 || Object.keys(b.providerOptions ?? {}).length > 0),
      });
      if (contextError) throw contextError;
      if (
        input.request.preserveProviderStreamBoundaries !== true &&
        isZeroOutputModelCompletion({ finishReason: result.finishReason, rawFinishReason, reasoningLength, textLength: text.length, toolCallCount: toolCalls?.length ?? 0, usage }) &&
        canRetryEmptyCompletion({ abortSignal: input.request.abortSignal, attempt, maxAttempts: input.retry.maxAttempts, retryCount: emptyCompletionRetryCount })
      ) {
        const completedAt = Date.now();
        logGenerateTextDiagnostics({ attempt, completedAt, logger: input.logger, result, startedAt, statusContext, toolCallCount: toolCalls?.length ?? 0, usage });
        emptyCompletionRetryCount += 1;
        await scheduleEmptyCompletionRetry({
          abortSignal: input.request.abortSignal, admission, attempt, completedAt, errorPhase: "response", logger: input.logger,
          modelRequestAdmission: input.request.modelRequestAdmission, requestHeaders, requestStatusSink: input.request.statusSink,
          responseHeaders, retry: input.retry, retryBudgetAttempt, startedAt, statusContext, statusSink: input.statusSink,
        });
        continue;
      }
      const completedAt = Date.now();

      await observeGenerateCompletion(input, {
        attempt, attemptRequest, startedAt, isDev, options, recordModelIO, resolved,
        statusContext, admission, requestHeaderCount, requestHeaders,
      }, completion, result, completedAt);

      return {
        text,
        ...(textBlocks ? { textBlocks } : {}),
        finishReason: result.finishReason,
        usage,
        reasoning,
        toolCalls,
        toolResults,
        sources,
        providerMetadata: result.providerMetadata as Record<string, unknown> | undefined,
        ...(signatureRepairAttempted ? { signedReasoningReset: true } : {}),
      };
    } catch (error) {
      // Integration of entering attempt try; and stream Consistently retain the network’s prior evidence missing typing errors.
      if (
        error instanceof ModelProtocolError &&
        error.code === ModelErrorCode.ModelRequestAuthMissing
      )
        throw error;
      const completedAt = Date.now();
      const classified = classifyModelFailure(error, input.request.abortSignal);
      if (error instanceof RuntimeHeadersRefreshError) {
        classified.message = error.message;
        classified.retryable = false;
      }
      const failure: ClassifiedModelFailure = classified;
      const rawResponseHeaders = getResponseHeaders(unwrapRetryError(error));
      const responseHeaders = sanitizeModelNetworkHeaders(rawResponseHeaders);
      const repairedMessages =
        !signatureRepairAttempted && resolved.providerKind === "anthropic"
          ? repairReasoningHistoryAfterSignatureRejection(requestMessages, error)
          : undefined;
      const retryWithRepairedHistory = repairedMessages !== undefined;
      if (repairedMessages) {
        // Signs only to produce it thinking block Examples: clearly signed the exam 400 The time,
        // Just replace the copy of this request and give one not the normal retry Budget physical request opportunity; cannot pass
        // fallback attempt Recycled requestId, cannot be rewrite either canonical history.
        signatureRepairAttempted = true;
        requestMessages = repairedMessages;
        input.onSignatureRepair?.(repairedMessages);
        statusContext = {
          ...statusContext,
          maxAttempts: statusMaxAttempts(1 + rateLimitRetryExtensions),
        };
      }
      // workflow Traffic (without a maximum budget) reads the strategy table rather than the classifier retryable; the budget is unchanged.
      const retryAllowed = retryAllowedByFailurePolicy(
        failure,
        retryBudget,
        inspectProviderFailure(error).providerErrorCode,
      );
      const canRetryWithinBudget =
        retryBudgetAllows(retryBudget, retryBudgetAttempt, input.retry.maxAttempts) && retryAllowed;
      const rateResetDelayMs =
        retryAllowed &&
        retryBudget !== ModelRetryBudget.Single &&
        input.request.modelFallbackAvailable !== true &&
        failure.reason === ModelFailureReason.RateLimited
          ? providerRateLimitResetDelayMs({
              providerId: String(statusContext.providerId),
              responseHeaders: rawResponseHeaders,
              statusCode: failure.statusCode,
            })
          : undefined;
      const extendsRetryBudget = !canRetryWithinBudget && rateResetDelayMs !== undefined;
      if (extendsRetryBudget) {
        rateLimitRetryExtensions += 1;
        statusContext = {
          ...statusContext,
          maxAttempts: statusMaxAttempts(
            Number(signatureRepairAttempted) + rateLimitRetryExtensions,
          ),
        };
      }
      const canRetry = retryWithRepairedHistory || canRetryWithinBudget || extendsRetryBudget;

      await observeGenerateFailure(input, {
        attempt, attemptRequest, startedAt, isDev, options, recordModelIO, resolved,
        statusContext, admission, requestHeaderCount, requestHeaders,
      }, { error, completedAt, failure, canRetry, responseHeaders });

      if (!canRetry) {
        const sharedDelayMs = rateResetDelayMs ?? failure.retryAfterMs;
        if (failure.reason === ModelFailureReason.RateLimited && sharedDelayMs && sharedDelayMs > 0) {
          recordSharedAdmissionRetryCooldown({
            providerId: String(statusContext.providerId),
            modelId: String(statusContext.modelId),
            delayMs: sharedDelayMs,
          });
        }
        logRetryDelayDecision({ attempt, canRetry, failure, logger: input.logger, responseHeaders, statusContext });
        throw toAdapterError(error, failure, statusContext, attempt, {
          errorPhase: requestInvocationCompleted ? "response" : "prepare",
        });
      }

      if (retryWithRepairedHistory) {
        input.logger?.warn("Retrying model request after thinking signature rejection", {
          attempt,
          event: "model.reasoning_signature_repair.retry",
          maxAttempts: statusContext.maxAttempts,
          nextAttempt: attempt + 1,
          requestId: statusContext.requestId,
          status: "waiting",
          ...thinkingSignatureRejectionEvidence(error, rawResponseHeaders),
        });
        await publishRetryScheduledStatus(
          input,
          statusContext,
          attempt,
          0,
          { ...failure, retryReason: ModelRetryReason.ReasoningSignatureRepair },
          requestHeaders,
          responseHeaders,
          admission,
        );
        continue;
      }

      const { delayMs, admissionCooldownMs, backoffMs: loggedBackoffMs, scheduledFailure } =
        resolveScheduledRetryWait({
          admission: input.request.modelRequestAdmission,
          attempt: retryBudgetAttempt,
          failure,
          providerResetDelayMs: rateResetDelayMs,
          retry: input.retry,
          statusContext,
        });
      logRetryDelayDecision({
        admissionCooldownMs,
        attempt,
        backoffMs: loggedBackoffMs,
        canRetry,
        delayMs,
        failure: scheduledFailure,
        logger: input.logger,
        responseHeaders,
        statusContext,
      });

      await publishRetryScheduledStatus(
        input,
        statusContext,
        attempt,
        delayMs,
        scheduledFailure,
        requestHeaders,
        responseHeaders,
        admission,
      );

      // No ticket during the time of evasion: the slot place is given to others, try again access.
      admission.release();
      try {
        await sleep(delayMs, input.request.abortSignal);
      } catch (sleepError) {
        const sleepFailure = classifyModelFailure(sleepError, input.request.abortSignal);
        const sleepResponseHeaders = sanitizeModelNetworkHeaders(
          getResponseHeaders(unwrapRetryError(sleepError)),
        );
        await publishModelStatus(
          {
            ...statusContext,
            attempt,
            message: sleepFailure.message,
            reason: sleepFailure.reason,
            requestHeaderCount,
            requestHeaders,
            responseHeaderCount: Object.keys(sleepResponseHeaders).length,
            responseHeaders: sleepResponseHeaders,
            retryable: false,
            statusCode: sleepFailure.statusCode,
            ...modelFailureStatusFields(sleepError, sleepFailure, "connect"),
            timestamp: new Date().toISOString(),
            type: "model_request_failed",
          },
          {
            // The bills for the period of evasion have been returned: this cancellation does not belong to any attempt and does not transfer the bills.
            ...statusPublishOptions(input),
            failureError: unwrapRetryError(sleepError),
          },
        );
        throw toAdapterError(sleepError, sleepFailure, statusContext, attempt, {
          errorPhase: "connect",
        });
      }
    } finally {
      admission.release();
    }
  }

  throw new AiSdkModelAdapterError(
    ModelErrorCode.ModelRequestFailed,
    "Model request failed before an attempt could complete",
    { context: { requestId: baseStatusContext.requestId } },
  );
}
