import { CoreErrorType, ModelErrorCode, createCoreError, isCoreError } from "../deps.js";
import type { ModelUsage } from "../deps.js";
import { isPlainRecord, stringProperty } from "./data.js";
import {
  createCoreErrorFromProviderBusinessLike,
  findProviderBusinessFailureInMetadata,
} from "./provider-business-error.js";

export function readRawFinishReason(
  providerMetadata: Record<string, unknown> | undefined,
): string | undefined {
  if (!providerMetadata) return undefined;
  const direct = providerMetadata.rawFinishReason;
  return typeof direct === "string" ? direct : undefined;
}

export function isContextExceededFinishReason(
  finishReason: string | undefined,
  rawFinishReason: string | undefined,
): boolean {
  return (
    isModelContextExceededMarker(finishReason) || isModelContextExceededMarker(rawFinishReason)
  );
}

export function createModelContextExceededFinishError(input: {
  finishReason: string | undefined;
  rawFinishReason: string | undefined;
}) {
  return createCoreError(
    CoreErrorType.ModelContextExceeded,
    "Model request exceeded the provider context window.",
    {
      context: {
        finishReason: input.finishReason,
        rawFinishReason: input.rawFinishReason,
      },
      recoverable: true,
      retryable: true,
    },
  );
}

export function createCompactRapidRefillError(input: {
  consecutiveRapidRefills: number;
  maxConsecutiveRapidRefills: number;
  toolTurnThreshold: number;
  toolTurnsSinceCompact: number;
}) {
  return createCoreError(
    CoreErrorType.ModelContextExceeded,
    `Autocompact stopped because the context refilled within fewer than ${input.toolTurnThreshold} tool turns after compaction ${input.maxConsecutiveRapidRefills} times in a row. A file or tool output may be too large. Read it in smaller chunks, or start a new session.`,
    {
      context: {
        consecutiveRapidRefills: input.consecutiveRapidRefills,
        maxConsecutiveRapidRefills: input.maxConsecutiveRapidRefills,
        reason: "compact_rapid_refill_breaker",
        toolTurnsSinceCompact: input.toolTurnsSinceCompact,
        toolTurnThreshold: input.toolTurnThreshold,
      },
      recoverable: true,
      retryable: true,
    },
  );
}

export function isSuspiciousEmptyModelResult(
  finishReason: string | undefined,
  responseLength: number,
  toolCallCount: number,
  usage?: ModelUsage,
): boolean {
  return (
    responseLength === 0 &&
    toolCallCount === 0 &&
    isNonStopFinish(finishReason) &&
    isZeroUsage(usage)
  );
}

/** The provider's typed finish reason for a Flint turn whose only tool call sits inside its reasoning (row 2217). */
export const TOOL_CALL_IN_REASONING_FINISH = "tool_call_in_reasoning";

export function isToolCallInReasoning(
  rawFinishReason: string | undefined,
  responseLength: number,
  toolCallCount: number,
): boolean {
  return rawFinishReason?.trim() === TOOL_CALL_IN_REASONING_FINISH && responseLength === 0 && toolCallCount === 0;
}

/** A turn that ended with its tool call written inside the reasoning is shown and retryable, never a silent stop. */
export function createToolCallInReasoningError(
  finishReason: string | undefined,
  model?: { modelId: string; providerId: string },
) {
  return createCoreError(
    CoreErrorType.ModelError,
    "The model wrote a tool call inside its reasoning instead of calling the tool, so nothing ran. Try again.",
    {
      context: {
        finishReason,
        ...(model ? { modelId: model.modelId, providerId: model.providerId } : {}),
        rawFinishReason: TOOL_CALL_IN_REASONING_FINISH,
        reason: TOOL_CALL_IN_REASONING_FINISH,
        source: "provider",
      },
      recoverable: true,
      retryable: true,
    },
  );
}

const SUSPICIOUS_EMPTY_MODEL_RESULT_MESSAGE =
  "Model returned no text, no tool calls, and no usage before completing the turn.";

function createSuspiciousEmptyModelResultError(
  finishReason: string | undefined,
  rawFinishReason: string | undefined,
  model?: { modelId: string; providerId: string },
) {
  return createCoreError(CoreErrorType.ModelError, SUSPICIOUS_EMPTY_MODEL_RESULT_MESSAGE, {
    context: {
      finishReason,
      ...(model ? { modelId: model.modelId, providerId: model.providerId } : {}),
      rawFinishReason,
      // UI/turn-errors Identify the empty completion, The Chinese documentation and Coding Plan Restore the movement.
      // The empty response can not only show the mark, otherwise the monitoring cannot provider/SSE Class failure is structured assembly.
      reason: "empty_model_response",
      source: "provider",
      suspiciousEmpty: true,
    },
    recoverable: true,
    retryable: true,
  });
}

/** Air flow terminal diagnosis: for core/adapters The Diary and UI Errors are due to contrast. */
export function buildSuspiciousEmptyDiagnostics(input: {
  finishReason: string | undefined;
  providerMetadata: Record<string, unknown> | undefined;
  rawFinishReason: string | undefined;
  outboundHeaderKeys?: string[];
}): Record<string, unknown> {
  const businessFailure = findProviderBusinessFailureInMetadata(input.providerMetadata);
  return {
    finishReason: input.finishReason ?? null,
    rawFinishReason: input.rawFinishReason ?? null,
    outboundHeaderKeys: input.outboundHeaderKeys ?? [],
    providerMetadataKeys: input.providerMetadata
      ? Object.keys(input.providerMetadata).slice(0, 20)
      : [],
    providerBusinessCodeFromMetadata: businessFailure?.providerCode ?? null,
    providerBusinessMessageFromMetadata: businessFailure?.message ?? null,
    responseBodySummaryFromMetadata: businessFailure?.responseBodySummary ?? null,
  };
}

export function finalizeSuspiciousEmptyModelResult(input: {
  finishReason: string | undefined;
  model: { modelId: string; providerId: string };
  providerMetadata: Record<string, unknown> | undefined;
  rawFinishReason: string | undefined;
}): void {
  const providerBusinessError = tryCreateProviderBusinessModelErrorFromMetadata(
    input.providerMetadata,
    input.model,
  );
  if (providerBusinessError) {
    throw providerBusinessError;
  }

  throw createSuspiciousEmptyModelResultError(
    input.finishReason,
    input.rawFinishReason,
    input.model,
  );
}

function tryCreateProviderBusinessModelErrorFromMetadata(
  providerMetadata: Record<string, unknown> | undefined,
  model?: { modelId: string; providerId: string },
): ReturnType<typeof createCoreError> | undefined {
  const failure = findProviderBusinessFailureInMetadata(providerMetadata);
  if (!failure) {
    return undefined;
  }

  // The adapter can surface a provider business error as an empty finish with zero usage, which
  // core would otherwise report as a suspicious empty completion. Recover providerCode from
  // providerMetadata first so the UI shows the business error instead.
  return createCoreError(CoreErrorType.ModelError, failure.message, {
    context: {
      ...(model ? { modelId: model.modelId, providerId: model.providerId } : {}),
      ...(failure.providerCode ? { providerCode: failure.providerCode } : {}),
      source: "provider",
      ...(failure.responseBodySummary ? { responseBodySummary: failure.responseBodySummary } : {}),
    },
    recoverable: true,
    retryable: false,
  });
}

function isNonStopFinish(finishReason?: string): boolean {
  const normalized = finishReason?.trim().toLowerCase();
  return normalized !== "stop" && normalized !== "tool-calls" && normalized !== "tool_calls";
}

function isZeroUsage(usage?: ModelUsage): boolean {
  if (!usage) return true;
  const total =
    usage.totalTokens ??
    (usage.inputTokens ?? 0) +
      (usage.outputTokens ?? 0) +
      (usage.cacheReadTokens ?? 0) +
      (usage.cacheWriteTokens ?? 0) +
      (usage.reasoningTokens ?? 0);
  return total === 0;
}

export function normalizeStreamError(error: unknown): Error {
  const providerBusinessError = createCoreErrorFromProviderBusinessLike(error);
  if (providerBusinessError) {
    return providerBusinessError;
  }

  if (error instanceof Error) {
    return error;
  }

  return new Error(
    typeof error === "string" ? error : (JSON.stringify(error) ?? "Model stream failed"),
  );
}

const MODEL_CONTEXT_EXCEEDED_MARKERS = new Set<string>([
  CoreErrorType.ModelContextExceeded,
  ModelErrorCode.ModelContextExceeded,
  "context_exceeded",
  "context_length_exceeded",
  "context_window_exceeded",
  "context_too_large",
  "model_context_window_exceeded",
  "prompt_too_long",
]);

const MODEL_MEDIA_TOO_LARGE_MARKERS = new Set<string>([
  "media_too_large",
  "media_payload_too_large",
  "image_too_large",
  "document_too_large",
]);

export function isModelContextExceededError(error: unknown): boolean {
  let current = error;
  const seen = new WeakSet<object>();

  for (let depth = 0; depth <= 6; depth += 1) {
    if (current === undefined || current === null) return false;
    if (typeof current !== "object") return false;
    if (seen.has(current)) return false;
    seen.add(current);

    if (isCoreError(current) && current.type === CoreErrorType.ModelContextExceeded) {
      return true;
    }

    const record = current as Record<string, unknown>;
    if (
      isModelContextExceededMarker(stringProperty(record, "type")) ||
      isModelContextExceededMarker(stringProperty(record, "code")) ||
      isModelContextExceededMarker(stringProperty(record, "reason")) ||
      isModelContextExceededMarker(stringProperty(record, "stopReason")) ||
      isModelContextExceededMessage(stringProperty(record, "message"))
    ) {
      return true;
    }

    const context = isPlainRecord(record.context) ? record.context : undefined;
    if (
      context &&
      (isModelContextExceededMarker(stringProperty(context, "type")) ||
        isModelContextExceededMarker(stringProperty(context, "code")) ||
        isModelContextExceededMarker(stringProperty(context, "reason")))
    ) {
      return true;
    }

    current = record.cause ?? record.lastError ?? record.error;
  }

  return false;
}

function isModelContextExceededMarker(value: string | undefined): boolean {
  return value !== undefined && MODEL_CONTEXT_EXCEEDED_MARKERS.has(value.trim().toLowerCase());
}

export function isModelMediaTooLargeError(error: unknown): boolean {
  let current = error;
  const seen = new WeakSet<object>();

  for (let depth = 0; depth <= 6; depth += 1) {
    if (current === undefined || current === null) return false;
    if (typeof current !== "object") return false;
    if (seen.has(current)) return false;
    seen.add(current);

    const record = current as Record<string, unknown>;
    if (
      isModelMediaTooLargeMarker(stringProperty(record, "type")) ||
      isModelMediaTooLargeMarker(stringProperty(record, "code")) ||
      isModelMediaTooLargeMarker(stringProperty(record, "reason")) ||
      isModelMediaTooLargeMessage(stringProperty(record, "message"))
    ) {
      return true;
    }

    const context = isPlainRecord(record.context) ? record.context : undefined;
    if (
      context &&
      (isModelMediaTooLargeMarker(stringProperty(context, "type")) ||
        isModelMediaTooLargeMarker(stringProperty(context, "code")) ||
        isModelMediaTooLargeMarker(stringProperty(context, "reason")))
    ) {
      return true;
    }

    current = record.cause ?? record.lastError ?? record.error;
  }

  return false;
}

function isModelMediaTooLargeMarker(value: string | undefined): boolean {
  return value !== undefined && MODEL_MEDIA_TOO_LARGE_MARKERS.has(value.trim().toLowerCase());
}

function isModelContextExceededMessage(value: string | undefined): boolean {
  const message = value?.trim().toLowerCase();
  if (!message) return false;
  return (
    (message.includes("context") && message.includes("exceed")) ||
    (message.includes("context") && message.includes("too long")) ||
    (message.includes("prompt") && message.includes("too long")) ||
    (message.includes("leaving no room for a response") && message.includes("window"))
  );
}

function isModelMediaTooLargeMessage(value: string | undefined): boolean {
  const message = value?.trim().toLowerCase();
  if (!message) return false;
  return (
    (message.includes("media") || message.includes("image") || message.includes("document")) &&
    (message.includes("too large") || message.includes("exceed"))
  );
}

// specs/provider-neutral-models.md "Images a model rejects": messages that name images together
// with a refusal. Checked only when the failed request carried images.
const IMAGE_REJECTION_PATTERNS: readonly RegExp[] = [
  /does(?: not|n't) support (?:image|images|vision|multimodal)/u,
  /(?:image|images|vision|multimodal)(?: input)? (?:is|are) not supported/u,
  /(?:image|images|vision)(?: input)? not supported/u,
  /image_url is only supported/u,
  /(?:invalid|unsupported|malformed|corrupt(?:ed)?) image/u,
  /could not (?:process|decode|read|load) (?:the )?image/u,
  /unable to (?:process|decode|read|load) (?:the )?image/u,
  /mmproj|multimodal projector/u,
  /images? (?:is |are )?too large|images? (?:size )?exceeds?/u,
  /(?:model|endpoint) (?:cannot|can't) (?:accept|read|see|process) images?/u,
];

function isImageRejectionMessage(value: string | undefined): boolean {
  const message = value?.trim().toLowerCase();
  if (!message) return false;
  return IMAGE_REJECTION_PATTERNS.some((pattern) => pattern.test(message));
}

/**
 * Whether a failed model request was refused because of the images it carried: a media-too-large
 * marker, or an image refusal in the error message (also inside `cause`, a retry's `lastError`,
 * or a provider body kept on the error). Context-window errors never count.
 */
export function isModelImageRejectedError(error: unknown): boolean {
  if (isModelContextExceededError(error)) return false;
  if (isModelMediaTooLargeError(error)) return true;
  let current = error;
  const seen = new WeakSet<object>();
  for (let depth = 0; depth <= 6; depth += 1) {
    if (current === undefined || current === null) return false;
    if (typeof current === "string") return isImageRejectionMessage(current);
    if (typeof current !== "object") return false;
    if (seen.has(current)) return false;
    seen.add(current);
    const record = current as Record<string, unknown>;
    if (
      isImageRejectionMessage(stringProperty(record, "message")) ||
      isImageRejectionMessage(stringProperty(record, "responseBody"))
    ) {
      return true;
    }
    const context = isPlainRecord(record.context) ? record.context : undefined;
    if (
      context &&
      (isImageRejectionMessage(stringProperty(context, "providerMessage")) ||
        isImageRejectionMessage(stringProperty(context, "responseBody")) ||
        isImageRejectionMessage(stringProperty(context, "message")))
    ) {
      return true;
    }
    current = record.cause ?? record.lastError ?? record.error;
  }
  return false;
}
