import { ModelFailureReason as ModelFailureReasonValue, ModelRetryBudget } from "@orvlet/contracts";
import {
  findProviderBusinessError,
  inspectProviderFailure,
  type ClassifiedModelFailure,
} from "./failure-classifier.js";
import { getErrorCode, getHttpResponseStatus, unwrapRetryError } from "./failure-inspection.js";
import { isModelStreamIdleTimeoutError } from "./stream-idle-timeout.js";
import { retryBudgetAllows } from "./retry-budget.js";
import { providerRateLimitResetDelayMs } from "./runner-retry.js";
import { retryAllowedByFailurePolicy } from "./workflow-model-failure-policy.js";
import type { StreamFailurePhase } from "./stream-types.js";

export function classifyStreamFailurePhase(input: {
  emittedRetryBoundaryEvent: boolean;
  httpResponseStatus?: number;
  responseHeaders: Record<string, string>;
  streamErrorChunkObserved?: boolean;
  streamIteratorCreated?: boolean;
}): StreamFailurePhase | undefined {
  if (input.streamIteratorCreated === false) {
    return "request_setup";
  }
  if (input.emittedRetryBoundaryEvent) {
    return "response_body";
  }

  const responseStatus = input.httpResponseStatus;
  if (responseStatus !== undefined) {
    if (responseStatus >= 200 && responseStatus < 300) {
      return "response_body";
    }
    if (responseStatus >= 300 && responseStatus < 600) {
      return "request_setup";
    }
  }

  if (input.streamErrorChunkObserved) {
    // error chunk Proof of itself stream body It has begun; it is ProviderBusinessError.statusCode
    // Maybe it’s just a business class, not a reversal HTTP request setup. clearly transport status priority by the above branch.
    return "response_body";
  }

  const contentType = readHeader(input.responseHeaders, "content-type")?.toLowerCase();
  if (contentType?.includes("text/event-stream")) {
    return "response_body";
  }
  return undefined;
}

export function compactStreamFailureContext(
  preserveProviderStreamBoundaries: boolean | undefined,
  streamFailurePhase: StreamFailurePhase | undefined,
  httpResponseStatus?: number,
): Record<string, unknown> | undefined {
  if (preserveProviderStreamBoundaries !== true || !streamFailurePhase) {
    return undefined;
  }
  return {
    ...(httpResponseStatus !== undefined ? { httpResponseStatus } : {}),
    streamFailurePhase,
  };
}

export function resolveStreamFailureDecision(input: {
  attempt: number;
  emittedRetryBoundaryEvent: boolean;
  error: unknown;
  failure: ClassifiedModelFailure;
  maxAttempts: number;
  modelFallbackAvailable?: boolean;
  preserveProviderStreamBoundaries?: boolean;
  providerId: string;
  responseHeaders: Record<string, string>;
  providerRateLimitHeaders?: Record<string, string>;
  retryBudget?: ModelRetryBudget;
  streamErrorChunkObserved?: boolean;
  streamIteratorCreated?: boolean;
}): {
  canRetry: boolean;
  context?: Record<string, unknown>;
  providerResetDelayMs?: number;
  requiresBudgetExtension: boolean;
} {
  const httpResponseStatus = input.preserveProviderStreamBoundaries
    ? resolveCompactHttpResponseStatus(input.error)
    : undefined;
  const streamFailurePhase = input.preserveProviderStreamBoundaries
    ? classifyStreamFailurePhase({
        emittedRetryBoundaryEvent: input.emittedRetryBoundaryEvent,
        httpResponseStatus,
        responseHeaders: input.responseHeaders,
        streamErrorChunkObserved: input.streamErrorChunkObserved,
        streamIteratorCreated: input.streamIteratorCreated,
      })
    : undefined;

  const providerCode = inspectProviderFailure(input.error).providerErrorCode;
  const retryAllowed = retryAllowedByFailurePolicy(input.failure, input.retryBudget, providerCode);
  const providerResetDelay =
    retryAllowed &&
    input.modelFallbackAvailable !== true &&
    input.failure.reason === ModelFailureReasonValue.RateLimited
      ? providerRateLimitResetDelayMs({
          providerId: input.providerId,
          responseHeaders: input.providerRateLimitHeaders,
          statusCode: input.failure.statusCode,
        })
      : undefined;
  const attemptBudgetAllows = retryBudgetAllows(input.retryBudget, input.attempt, input.maxAttempts);
  const canRetry = canRetryStreamFailure({
    attempt: input.attempt,
    emittedRetryBoundaryEvent: input.emittedRetryBoundaryEvent,
    error: input.error,
    failure: input.failure,
    httpResponseStatus,
    maxAttempts: input.maxAttempts,
    preserveProviderStreamBoundaries: input.preserveProviderStreamBoundaries,
    providerResetDelayMs: providerResetDelay,
    retryBudget: input.retryBudget,
    streamFailurePhase,
  });

  return {
    canRetry,
    requiresBudgetExtension:
      canRetry && !attemptBudgetAllows && providerResetDelay !== undefined,
    ...(canRetry && providerResetDelay !== undefined
      ? { providerResetDelayMs: providerResetDelay }
      : {}),
    context: compactStreamFailureContext(
      input.preserveProviderStreamBoundaries,
      streamFailurePhase,
      httpResponseStatus,
    ),
  };
}

export function canRetryStreamFailure(input: {
  attempt: number;
  emittedRetryBoundaryEvent: boolean;
  error: unknown;
  failure: ClassifiedModelFailure;
  httpResponseStatus?: number;
  maxAttempts: number;
  preserveProviderStreamBoundaries?: boolean;
  providerResetDelayMs?: number;
  retryBudget?: ModelRetryBudget;
  streamFailurePhase?: StreamFailurePhase;
}): boolean {
  // workflow Traffic (no maximum budget) does not read the classifier retryable, Read the Strategy Table: Only the certainty model side error
  // not to try again; 3008/3009/3010 This kind of limit is here retry.
  const providerCode = inspectProviderFailure(input.error).providerErrorCode;
  // The output is not returned after it has been issued core of stream recovery); The budget is in unbounded to open.
  const attemptBudgetAllows = retryBudgetAllows(input.retryBudget, input.attempt, input.maxAttempts);
  const canExtendForProviderReset =
    input.retryBudget !== ModelRetryBudget.Single && input.providerResetDelayMs !== undefined;
  if (
    input.emittedRetryBoundaryEvent ||
    (!attemptBudgetAllows && !canExtendForProviderReset)
  ) {
    return false;
  }

  if (input.failure.reason === ModelFailureReasonValue.Cancelled) {
    return false;
  }

  if (
    input.preserveProviderStreamBoundaries === true &&
    isCompactStaleStreamFailure(input.error, input.httpResponseStatus)
  ) {
    // compact Request for permission to re-test EPIPE/ConnectionClosed; They are not generally
    // model failure retryable In general, it must be first gate and judgment.
    return true;
  }

  if (!retryAllowedByFailurePolicy(input.failure, input.retryBudget, providerCode)) {
    return false;
  }

  // setup failure There is reserve adapter/API retry; compact of SSE protocol/business body error
  // No more, after expiration non-stream fallback by Core by commit boundary to deal.
  return (
    input.preserveProviderStreamBoundaries !== true || input.streamFailurePhase !== "response_body"
  );
}

export function resolveCompactHttpResponseStatus(error: unknown): number | undefined {
  const unwrapped = unwrapRetryError(error);
  // ProviderBusinessError.responseStatus is fetch The layer is retained transport status; The external
  // APICallError/statusCode It may have been covered by the business code, so this hard proof must be used in priority.
  return findProviderBusinessError(unwrapped)?.responseStatus ?? getHttpResponseStatus(unwrapped);
}

export function isCompactStaleStreamFailure(
  error: unknown,
  httpResponseStatus: number | undefined,
): boolean {
  const unwrapped = unwrapRetryError(error);
  if (isModelStreamIdleTimeoutError(unwrapped)) {
    return true;
  }

  if (isCompactStaleCode(getErrorCode(unwrapped))) {
    return true;
  }
  if (httpResponseStatus !== undefined) {
    return false;
  }

  const providerCode = findProviderBusinessError(unwrapped)?.providerCode;
  return isCompactStaleCode(typeof providerCode === "number" ? String(providerCode) : providerCode);
}

export function isCompactStaleCode(value: string | undefined): boolean {
  const normalized = value?.trim().toUpperCase();
  return normalized === "ECONNRESET" || normalized === "EPIPE" || normalized === "CONNECTIONCLOSED";
}

export function readHeader(headers: Record<string, string>, name: string): string | undefined {
  const normalizedName = name.toLowerCase();
  return Object.entries(headers).find(([key]) => key.toLowerCase() === normalizedName)?.[1];
}
