import type { TextStreamPart, ToolSet } from "ai";
import type { ModelStreamEvent } from "@orvlet/contracts";
import { ModelTransportKind as ModelTransportKindValue } from "@orvlet/contracts";
import { classifyModelFailure } from "./failure-classifier.js";
import { createModelCredentialOutputBoundary } from "./model-credential-output.js";
import { getResponseHeaders, unwrapRetryError } from "./failure-inspection.js";
import { createLinkedAbortController, resolveModelStreamIdleTimeoutMs } from "./stream-idle-timeout.js";
import { createStreamDiagnostics } from "./runner-diagnostics.js";
import { createStreamTextOptions } from "./runner-options.js";
import { isDevelopmentModelIOEnv, shouldRecordModelIO } from "./runner-debug.js";
import { admitAttempt, type AttemptAdmission } from "./request-admission.js";
import { createAttemptStreamCadence } from "./stream-cadence.js";
import { retryAttemptLoopContinues, retryBudgetMaxAttempts } from "./retry-budget.js";
import { toAdapterError } from "./runner-retry.js";
import {
  admissionWaitPublishers,
  createAttemptStatusContext,
  createStatusContext,
  publishModelStatus,
} from "./runner-status.js";
import { StreamingToolCallAssembler } from "./streaming-tool-call-assembler.js";
import type { AiSdkStreamTextResult, ResolvedAiSdkModel, AiSdkStreamTextOptions } from "./runner-runtime.js";
import { modelFailureStatusFields } from "./runner-failure-attribution.js";
import {
  repairReasoningHistoryAfterSignatureRejection,
  thinkingSignatureRejectionEvidence,
} from "./reasoning-history-normalization.js";
import type { StreamTextInput } from "./stream-types.js";
import type { StreamAttemptContext } from "./stream-attempt-context.js";
import { statusPublishOptions } from "./stream-status.js";
import { publishStreamVisibleMilestones } from "./stream-observation.js";
import { consumeStreamAttempt } from "./stream-consume.js";
import { flushStreamAttempt } from "./stream-flush.js";
import { completeStreamAttempt } from "./stream-completion.js";
import { failStreamAttempt } from "./stream-failed.js";
import { finalizeStreamAttempt } from "./stream-finalize.js";

export async function* runStreamTextAttempts(
  input: StreamTextInput,
  output: ReturnType<typeof createModelCredentialOutputBoundary>,
): AsyncGenerator<ModelStreamEvent> {
  // Retry budget guard: only relaxes the conditions for instant failure;
  // `emittedRetryBoundaryEvent` rules that are not retested are unchanged; a state event with maxAttempts 0 means no limit.
  const retryBudget = input.request.modelRetryBudget;
  const statusMaxAttempts = (extraAttempts: number): number =>
    retryBudgetMaxAttempts(retryBudget, input.retry.maxAttempts + extraAttempts);
  const baseStatusContext = createStatusContext({
    maxAttempts: statusMaxAttempts(0),
    request: input.request,
    resolved: input.resolved,
    transport: ModelTransportKindValue.Sse,
  });
  const recordModelIO = shouldRecordModelIO(input.env);
  const isDev = isDevelopmentModelIOEnv(input.env);
  let requestMessages = input.request.messages;
  let signatureRepairAttempted = false;
  let rateLimitRetryExtensions = 0;
  const extendRateLimitRetryBudget = () => {
    rateLimitRetryExtensions += 1;
    return statusMaxAttempts(Number(signatureRepairAttempted) + rateLimitRetryExtensions);
  };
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
    const startedAt = Date.now();
    // After SSE idle timeout is retried, if the first request window is still fixed, the same section provider's silent window is easily interrupted repeatedly.
    // For core recovery and adapter retries, the interval increases by 30s each time.
    const streamIdleTimeoutMs = resolveModelStreamIdleTimeoutMs({
      baseTimeoutMs: input.streamIdleTimeoutMs,
      retryNumber: (input.request.streamIdleTimeoutRetryNumber ?? 0) + retryBudgetAttempt - 1,
    });
    let emittedEvent = false;
    let emittedRetryBoundaryEvent = false;
    let emittedError = false;
    let retryScheduledFromStreamChunk = false;
    const pendingRetrySafeEvents: ModelStreamEvent[] = [];
    const diagnostics = createStreamDiagnostics();
    const attemptAbortController = createLinkedAbortController(input.request.abortSignal);
    const attemptRequest = {
      ...input.request,
      abortSignal: attemptAbortController.signal,
      messages: requestMessages,
    };
    let statusContext = createAttemptStatusContext(
      {
        ...baseStatusContext,
        maxAttempts: statusMaxAttempts(Number(signatureRepairAttempted) + rateLimitRetryExtensions),
      },
      attempt,
    );
    const toolCallAssembler = new StreamingToolCallAssembler({
      logger: input.logger,
      ...(input.resolved.providerKind === "openai" && input.resolved.toolWire ? { toolWire: input.resolved.toolWire } : {}),
      ...(input.resolved.providerKind === "openai-compatible" && (attemptRequest.tools?.length ?? 0) > 0
        ? { xmlRecoveryToolNames: attemptRequest.tools!.map((tool) => tool.name) }
        : {}),
    });
    let streamIterator: AsyncIterator<TextStreamPart<ToolSet>> | undefined;
    let streamReachedNaturalEnd = false;
    let stoppedBeforeProviderEnd = false;
    let attemptFailed = false;
    let awaitIteratorClose = false;
    let terminalStatusPublished = false;
    // The outermost try, so the catch branch can also obtain the options/result failure record for model-io.
    let options: ReturnType<typeof createStreamTextOptions> | undefined;
    let result: AiSdkStreamTextResult | undefined;
    let requestHeaders: Record<string, string> = {};
    let requestHeaderCount = 0;
    let resolved = input.resolved;
    let timeToFirstProviderEventMs: number | undefined;
    let timeToFirstContentMs: number | undefined;
    let timeToFirstTextMs: number | undefined;
    let streamMaxIdleMs = 0;
    let streamStallCount = 0;
    let streamOutputCommitted = false;
    let admissionWaitMs: number | undefined;
    const streamCadence = createAttemptStreamCadence(startedAt, statusContext.requestId);
    const repairThinkingSignatureRejection = (error: unknown): boolean => {
      if (signatureRepairAttempted || resolved.providerKind !== "anthropic") {
        return false;
      }
      const repairedMessages = repairReasoningHistoryAfterSignatureRejection(
        requestMessages,
        error,
      );
      if (!repairedMessages) return false;

      // Only marks the generated thinking block as valid. When the output is merely replaced, the flow has not yet been submitted.
      // This request is a copy, providing an opportunity for a non-normal retry budget and a new requestId.
      // You cannot write the cleanup results to canonical history.
      signatureRepairAttempted = true;
      requestMessages = repairedMessages;
      input.onSignatureRepair?.(repairedMessages);
      input.logger?.warn("Retrying model stream after thinking signature rejection", {
        attempt,
        event: "model.reasoning_signature_repair.retry",
        maxAttempts: input.retry.maxAttempts + 1,
        nextAttempt: attempt + 1,
        requestId: statusContext.requestId,
        status: "waiting",
        ...thinkingSignatureRejectionEvidence(error, getResponseHeaders(unwrapRetryError(error))),
      });
      return true;
    };
    const publishVisibleMilestones = (observation: { contentMs?: number; textMs?: number }): Promise<void> =>
      publishStreamVisibleMilestones(context, observation);

    // Process-level access: each attempt sends a pre-time slot.
    // Returns at the end of this attempt (success / failure / thrown out / consumer left the flow); finally, escape sleep returns to the first.
    // Cancelled while waiting → same path as cancelled sleep: note that the connect stage is cancelled and throws out a failure.
    let admission: AttemptAdmission;
    const admissionStartedAt = Date.now();
    try {
      admission = await admitAttempt({
        admission: input.request.modelRequestAdmission,
        model: { providerId: String(resolved.providerId), modelId: String(resolved.modelId) },
        signal: input.request.abortSignal,
        ...admissionWaitPublishers(statusContext, attempt, statusPublishOptions(input)),
      });
    } catch (admitError) {
      attemptAbortController.cleanup();
      const admitFailure = classifyModelFailure(admitError, input.request.abortSignal);
      await publishModelStatus(
        {
          ...statusContext,
          attempt,
          durationMs: Date.now() - startedAt,
          message: admitFailure.message,
          reason: admitFailure.reason,
          requestHeaderCount,
          requestHeaders,
          retryable: false,
          statusCode: admitFailure.statusCode,
          streamOutputCommitted,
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
    admissionWaitMs = Date.now() - admissionStartedAt;

    const context: StreamAttemptContext = {
      input,
      output,
      retryBudget,
      attempt,
      retryBudgetAttempt,
      startedAt,
      streamIdleTimeoutMs,
      pendingRetrySafeEvents,
      diagnostics,
      attemptAbortController,
      attemptRequest,
      toolCallAssembler,
      streamCadence,
      statusMaxAttempts,
      recordModelIO,
      isDev,
      extendRateLimitRetryBudget,
      repairThinkingSignatureRejection,
      publishVisibleMilestones,
      admission,
      admissionWaitMs,
      get rateLimitRetryExtensions() { return rateLimitRetryExtensions; },
      get signatureRepairAttempted() { return signatureRepairAttempted; },
      get resolved() { return resolved; },
      set resolved(value: ResolvedAiSdkModel) { resolved = value; },
      get statusContext() { return statusContext; },
      set statusContext(value: ReturnType<typeof createAttemptStatusContext>) { statusContext = value; },
      get options() { return options; },
      set options(value: AiSdkStreamTextOptions | undefined) { options = value; },
      get result() { return result; },
      set result(value: AiSdkStreamTextResult | undefined) { result = value; },
      get streamIterator() { return streamIterator; },
      set streamIterator(value: AsyncIterator<TextStreamPart<ToolSet>> | undefined) { streamIterator = value; },
      get streamReachedNaturalEnd() { return streamReachedNaturalEnd; },
      set streamReachedNaturalEnd(value: boolean) { streamReachedNaturalEnd = value; },
      get stoppedBeforeProviderEnd() { return stoppedBeforeProviderEnd; },
      set stoppedBeforeProviderEnd(value: boolean) { stoppedBeforeProviderEnd = value; },
      get attemptFailed() { return attemptFailed; },
      set attemptFailed(value: boolean) { attemptFailed = value; },
      get awaitIteratorClose() { return awaitIteratorClose; },
      set awaitIteratorClose(value: boolean) { awaitIteratorClose = value; },
      get terminalStatusPublished() { return terminalStatusPublished; },
      set terminalStatusPublished(value: boolean) { terminalStatusPublished = value; },
      get emittedEvent() { return emittedEvent; },
      set emittedEvent(value: boolean) { emittedEvent = value; },
      get emittedRetryBoundaryEvent() { return emittedRetryBoundaryEvent; },
      set emittedRetryBoundaryEvent(value: boolean) { emittedRetryBoundaryEvent = value; },
      get emittedError() { return emittedError; },
      set emittedError(value: boolean) { emittedError = value; },
      get retryScheduledFromStreamChunk() { return retryScheduledFromStreamChunk; },
      set retryScheduledFromStreamChunk(value: boolean) { retryScheduledFromStreamChunk = value; },
      get requestHeaders() { return requestHeaders; },
      set requestHeaders(value: Record<string, string>) { requestHeaders = value; },
      get requestHeaderCount() { return requestHeaderCount; },
      set requestHeaderCount(value: number) { requestHeaderCount = value; },
      get timeToFirstProviderEventMs() { return timeToFirstProviderEventMs; },
      set timeToFirstProviderEventMs(value: number | undefined) { timeToFirstProviderEventMs = value; },
      get timeToFirstContentMs() { return timeToFirstContentMs; },
      set timeToFirstContentMs(value: number | undefined) { timeToFirstContentMs = value; },
      get timeToFirstTextMs() { return timeToFirstTextMs; },
      set timeToFirstTextMs(value: number | undefined) { timeToFirstTextMs = value; },
      get streamMaxIdleMs() { return streamMaxIdleMs; },
      set streamMaxIdleMs(value: number) { streamMaxIdleMs = value; },
      get streamStallCount() { return streamStallCount; },
      set streamStallCount(value: number) { streamStallCount = value; },
      get streamOutputCommitted() { return streamOutputCommitted; },
      set streamOutputCommitted(value: boolean) { streamOutputCommitted = value; },
      get emptyCompletionRetryCount() { return emptyCompletionRetryCount; },
      set emptyCompletionRetryCount(value: number) { emptyCompletionRetryCount = value; },
    };

    try {
      const prepared = yield* consumeStreamAttempt(context);
      if (retryScheduledFromStreamChunk) {
        continue;
      }
      yield* flushStreamAttempt(context);
      if (await completeStreamAttempt(context, prepared.streamResult, prepared.streamOptions)) {
        continue;
      }
      return;
    } catch (error) {
      await failStreamAttempt(context, error);
    } finally {
      await finalizeStreamAttempt(context);
    }
  }
}
