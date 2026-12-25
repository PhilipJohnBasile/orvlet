import { createPromptProgressThrottle, readPromptProgress } from "./prompt-progress.js";
import { readChoiceLogprobTokens } from "./token-confidence.js";
import { StreamQualityGuard, chatProfileFor, optionsForSensitivity } from "@orvlet/shared";
import type { ModelStreamEvent } from "@orvlet/contracts";
import {
  readNextWithStreamIdleTimeout,
  resolveAdaptiveStreamIdleTimeoutMs,
} from "./stream-idle-timeout.js";
import {
  createEmptyContextExceededError,
  isZeroOutputModelCompletion,
} from "./runner-diagnostics.js";
import { canRetryEmptyCompletion } from "./empty-completion-retry.js";
import { ReasoningStreamLoopGuard } from "./reasoning-stream-loop-guard.js";
import { createStreamTextOptions } from "./runner-options.js";
import { sanitizeModelNetworkHeaders } from "./runner-network-headers.js";
import { publishModelStatus, logModelLatencyMilestone } from "./runner-status.js";
import type { AiSdkStreamTextResult, AiSdkStreamTextOptions } from "./runner-runtime.js";
import { resolveModelForAttempt } from "./runner-runtime-headers.js";
import type { StreamAttemptContext } from "./stream-attempt-context.js";
import { handleStreamChunk } from "./stream-chunks.js";
import { compactDirectToolCallCommitEvent } from "./stream-boundaries.js";
import { statusPublishOptions } from "./stream-status.js";
import { observeVisibleStreamEvent } from "./stream-values.js";

export async function* consumeStreamAttempt(
  context: StreamAttemptContext,
): AsyncGenerator<ModelStreamEvent, { streamResult: AiSdkStreamTextResult; streamOptions: AiSdkStreamTextOptions }> {
  context.resolved = await resolveModelForAttempt({
    attempt: context.attempt,
    request: context.attemptRequest,
    resolveModel: context.input.resolveModel,
  });
  context.output.remember(context.resolved.redactCredentialDiagnostics);
  context.options = createStreamTextOptions({
    env: context.input.env,
    includeModelIO: context.recordModelIO,
    request: context.attemptRequest,
    resolved: context.resolved,
    statusContext: context.statusContext,
  });
  context.requestHeaders = sanitizeModelNetworkHeaders(context.options.headers);
  context.requestHeaderCount = Object.keys(context.requestHeaders).length;
  await publishModelStatus(
    {
      ...context.statusContext,
      attempt: context.attempt,
      requestHeaderCount: context.requestHeaderCount,
      requestHeaders: context.requestHeaders,
      timestamp: new Date(context.startedAt).toISOString(),
      type: "model_request_started",
    },
    statusPublishOptions(context.input, context.admission),
  );
  const streamOptions = context.options;
  const streamResult = context.streamCadence.run(() =>
    context.input.runtime.streamText({
      ...streamOptions,
      // The runner consumes error chunks and publishes redacted failures. The SDK's
      // default callback prints the original provider error before that boundary.
      onError: () => {},
    }),
  );
  context.result = streamResult;
  context.streamIterator = streamResult.fullStream[Symbol.asyncIterator]();

  // Per-family guard: open-weight models loop instead of stopping, so a repeating turn is cut
  // here rather than filling the context window. Frontier families keep sensitivity "off".
  // Apple Foundation Models runs RepetitionGuard natively inside the bridge (emitting a clean
  // finish_reason + usage frame), and compaction summary streams require intact provider boundaries.
  const chatProfile = chatProfileFor(String(context.resolved.modelId));
  const guardOptions =
    chatProfile.family === "apple" || context.input.request.preserveProviderStreamBoundaries === true
      ? null
      : optionsForSensitivity(chatProfile.repetitionSensitivity);
  const repetitionGuard = guardOptions ? new StreamQualityGuard(guardOptions) : null;
  // Provider-neutral reasoning_delta loop guard: runs for all providers (remote and local)
  // without requiring logprobs, skipping only boundary-preserving compaction streams.
  const reasoningLoopGuard =
    context.input.request.preserveProviderStreamBoundaries === true
      ? null
      : new ReasoningStreamLoopGuard();
  let openReasoningId: string | undefined;

  const adaptiveIdlePlan = resolveAdaptiveStreamIdleTimeoutMs({
    baseTimeoutMs: context.streamIdleTimeoutMs,
    retryNumber: 0,
    promptTokens: estimateRequestPromptTokens(context.attemptRequest.messages),
    reasoningEffort: context.statusContext.modelCall?.reasoning?.requestedLevel,
  });

  const promptProgressThrottle = createPromptProgressThrottle();
  streamLoop: while (true) {
    const activeIdleTimeoutMs =
      context.timeToFirstProviderEventMs === undefined
        ? adaptiveIdlePlan.firstByteTimeoutMs
        : adaptiveIdlePlan.midStreamTimeoutMs;
    const next = await readNextWithStreamIdleTimeout(context.streamIterator, {
      abortController: context.attemptAbortController.controller,
      onTimeout: async (error) => {
        context.streamStallCount += 1;
        context.streamMaxIdleMs = Math.max(context.streamMaxIdleMs, error.idleMs);
        await publishModelStatus(
          {
            ...context.statusContext,
            attempt: context.attempt,
            idleMs: error.idleMs,
            message: error.message,
            requestHeaderCount: context.requestHeaderCount,
            requestHeaders: context.requestHeaders,
            timeoutMs: error.timeoutMs,
            timestamp: new Date().toISOString(),
            type: "model_stream_stalled",
          },
          statusPublishOptions(context.input, context.admission),
        );
      },
      timeoutMs: activeIdleTimeoutMs,
    });
    if (next.done) {
      context.streamReachedNaturalEnd = true;
      break;
    }
    context.streamCadence.observe((next.value as { type?: unknown }).type, Date.now() - context.startedAt);
    if (context.timeToFirstProviderEventMs === undefined) {
      context.timeToFirstProviderEventMs = Date.now() - context.startedAt;
      logModelLatencyMilestone(context.statusContext, "model_first_provider_event", {
        attempt: context.attempt,
        elapsedMs: context.timeToFirstProviderEventMs,
        logger: context.input.logger,
      });
    }

    // Raw chunks arrive without compact boundaries only for prompt progress (the Orvlet Engine's
    // prompt_progress); they become a status, never stream content (specs/provider-neutral-models.md).
    if (next.value.type === "raw" && context.input.request.preserveProviderStreamBoundaries !== true) {
      // Chunk log-probabilities go to the step's loop monitor only (specs/loop-monitor.md).
      if (context.resolved.streamsTokenLogprobs && context.input.request.onTokenLogprobs) {
        const tokens = readChoiceLogprobTokens(next.value.rawValue);
        if (tokens.logprobs.length > 0) {
          try {
            context.input.request.onTokenLogprobs(tokens);
          } catch {
            // A watch failure never fails the model request.
          }
        }
      }
      const progress = readPromptProgress(next.value.rawValue);
      if (progress && promptProgressThrottle(progress, Date.now())) {
        await publishModelStatus(
          {
            ...context.statusContext,
            attempt: context.attempt,
            cached: progress.cached,
            processed: progress.processed,
            requestHeaderCount: context.requestHeaderCount,
            requestHeaders: context.requestHeaders,
            timestamp: new Date().toISOString(),
            total: progress.total,
            type: "model_prompt_progress",
          },
          statusPublishOptions(context.input, context.admission),
        );
      }
      continue;
    }

    let event: Awaited<ReturnType<typeof handleStreamChunk>>;
    try {
      event = await handleStreamChunk({
        admission: context.admission,
        attempt: context.attempt,
        chunk: next.value,
        diagnostics: context.diagnostics,
        emittedRetryBoundaryEvent: context.emittedRetryBoundaryEvent,
        input: context.input,
        pendingRetrySafeEvents: context.pendingRetrySafeEvents,
        requestHeaderCount: context.requestHeaderCount,
        requestHeaders: context.requestHeaders,
        repairThinkingSignatureRejection: context.repairThinkingSignatureRejection,
        extendRateLimitRetryBudget: context.extendRateLimitRetryBudget,
        retryBudgetAttempt: context.retryBudgetAttempt,
        startedAt: context.startedAt,
        statusContext: context.statusContext,
        toolCallAssembler: context.toolCallAssembler,
      });
    } catch (error) {
      const directToolCommit = compactDirectToolCallCommitEvent(context.input.request, next.value);
      if (directToolCommit) {
        // A complete direct tool-call is already a provider event; validate its name/input even if it is wrong.
        // Do not allow the adapter to reinstall SSE after the first failure incident.
        context.emittedRetryBoundaryEvent = true;
        for (const pendingEvent of context.pendingRetrySafeEvents.splice(0)) {
          context.emittedEvent = true;
          yield pendingEvent;
        }
        // none raw message-block provenance of provider It may be completely tool-call.
        // first to inferred block stop Giving to Hidden collector, Repeat errors and avoid them HTTP to reinstall.
        context.emittedEvent = true;
        yield directToolCommit;
      }
      throw error;
    }
    if (event.visibleEvents.some((visibleEvent) => visibleEvent.type === "finish")) {
      const contextError = createEmptyContextExceededError({
        finishReason: context.diagnostics.finishReason,
        rawFinishReason: context.diagnostics.rawFinishReason,
        hasAssistantContent:
          context.diagnostics.textDeltaChars > 0 || context.diagnostics.hasReasoningContent,
        toolCallCount: context.toolCallAssembler.snapshotNormalizedToolCalls().length,
        usage: context.diagnostics.usage,
      });
      // Enter the normal failure chain before yielding finish so Core triggers reactive compaction
      // directly instead of wasting output-token Continue turns.
      if (contextError) throw contextError;
    }
    const shouldHoldEmptyCompletionEvents =
      !event.emittedError &&
      event.visibleEvents.some((visibleEvent) => visibleEvent.type === "finish") &&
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
      });
    if (shouldHoldEmptyCompletionEvents) {
      // Hold finish and retry-safe prelude events until natural EOF confirms a generic empty
      // completion, preventing the first attempt's start/finish from leaking to the UI.
      event.visibleEvents.length = 0;
    }
    context.emittedError = context.emittedError || event.emittedError;
    context.emittedEvent = context.emittedEvent || event.emittedEvent;
    context.emittedRetryBoundaryEvent = context.emittedRetryBoundaryEvent || event.emittedRetryBoundaryEvent;

    if (repetitionGuard) {
      for (const visibleEvent of event.visibleEvents) {
        if (visibleEvent.type !== "text_delta" || !visibleEvent.text) continue;
        const verdict = repetitionGuard.observe(visibleEvent.text);
        if (!verdict.looping) continue;
        context.input.logger?.warn("model stream stopped: the model repeated itself", {
          family: chatProfile.family,
          modelId: String(context.resolved.modelId),
          signal: verdict.signal,
        });
        // The stop ends the turn successfully, but the provider response never reaches its end:
        // end the request now so a local server stops generating, and let completion skip the SDK
        // aggregates that only settle at the response's end (specs/provider-neutral-models.md).
        context.streamReachedNaturalEnd = true;
        context.stoppedBeforeProviderEnd = true;
        if (!context.attemptAbortController.signal.aborted) {
          context.attemptAbortController.controller.abort(
            new Error("Model stream stopped: the model repeated itself."),
          );
        }
        break streamLoop;
      }
    }

    if (event.retryScheduled) {
      // SSE error-chunk retry is normal control flow and bypasses catch; mark the attempt failed
      // explicitly so finally closes the old iterator/tee before the next physical request starts.
      context.attemptFailed = true;
      context.awaitIteratorClose = true;
      context.retryScheduledFromStreamChunk = true;
      break;
    }
    if (event.terminalError) {
      throw event.terminalError;
    }
    if (event.visibleEvents.length > 0) {
      for (const visibleEvent of event.visibleEvents) {
        if (visibleEvent.type === "reasoning_start") {
          openReasoningId = visibleEvent.id;
        } else if (visibleEvent.type === "reasoning_delta" && visibleEvent.id) {
          openReasoningId = visibleEvent.id;
        } else if (visibleEvent.type === "reasoning_end" && openReasoningId === visibleEvent.id) {
          openReasoningId = undefined;
        }

        if (reasoningLoopGuard && visibleEvent.type === "reasoning_delta" && visibleEvent.text) {
          const verdict = reasoningLoopGuard.observe(visibleEvent.text);
          if (verdict.looping) {
            context.input.logger?.warn("model stream stopped: reasoning loop detected", {
              event: "model.stream.reasoning_loop_detected",
              family: chatProfile.family,
              modelId: String(context.resolved.modelId),
              providerId: String(context.resolved.providerId),
              signal: verdict.signal,
              totalUnits: verdict.totalUnits,
              ...(verdict.period !== undefined ? { period: verdict.period } : {}),
              ...(verdict.coverage !== undefined ? { coverage: verdict.coverage } : {}),
            });
            if (openReasoningId !== undefined) {
              yield { type: "reasoning_end", id: openReasoningId };
              openReasoningId = undefined;
            }
            context.diagnostics.finishReason = "length";
            context.diagnostics.rawFinishReason = "reasoning_loop_guard";
            context.streamReachedNaturalEnd = true;
            context.stoppedBeforeProviderEnd = true;
            if (!context.attemptAbortController.signal.aborted) {
              context.attemptAbortController.controller.abort(
                new Error("Model stream stopped: reasoning loop detected."),
              );
            }
            yield {
              type: "finish",
              finishReason: "length",
              providerMetadata: {
                rawFinishReason: "reasoning_loop_guard",
                reasoningLoopGuard: {
                  signal: verdict.signal,
                  totalUnits: verdict.totalUnits,
                  ...(verdict.period !== undefined ? { period: verdict.period } : {}),
                  ...(verdict.coverage !== undefined ? { coverage: verdict.coverage } : {}),
                },
              },
              usage: context.diagnostics.usage ?? {},
              ...(context.signatureRepairAttempted ? { signedReasoningReset: true } : {}),
            };
            break streamLoop;
          }
        }

        const observation = observeVisibleStreamEvent(visibleEvent, Date.now() - context.startedAt);
        await context.publishVisibleMilestones(observation);
        context.streamOutputCommitted = context.streamOutputCommitted || observation.outputCommitted;
        yield visibleEvent.type === "finish" && context.signatureRepairAttempted
          ? { ...visibleEvent, signedReasoningReset: true }
          : visibleEvent;
      }
    }
  }

  return { streamResult, streamOptions };
}

function estimateRequestPromptTokens(messages: StreamAttemptContext["attemptRequest"]["messages"]): number {
  let chars = 0;
  for (const message of messages) {
    if (typeof message.content === "string") {
      chars += message.content.length;
    } else if (Array.isArray(message.content)) {
      for (const block of message.content) {
        if ("text" in block && typeof block.text === "string") chars += block.text.length;
      }
    }
  }
  return Math.ceil(chars / 3);
}
