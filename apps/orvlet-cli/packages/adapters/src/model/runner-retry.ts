import { performance } from "node:perf_hooks";
import {
  ModelErrorCode,
  ModelFailureReason,
  type Logger,
  type ModelRequestAdmission,
} from "@orvlet/contracts";
import { parseProviderRateLimitHeaders } from "@orvlet/shared/provider-rate-limits";
import { isProviderBusinessError } from "./model-execution.js";
import { findProviderBusinessError, type ClassifiedModelFailure } from "./failure-classifier.js";
import { readMappedAiSdkProviderBusinessError } from "./failure-ai-sdk-provider-error.js";
import { unwrapRetryError } from "./failure-inspection.js";
import {
  clearSharedAdmissionRetryCooldowns,
  readAdmissionRetryCooldownMs,
  readSharedAdmissionRetryCooldownMs,
  recordSharedAdmissionRetryCooldown,
} from "./request-admission.js";
export {
  clearSharedAdmissionRetryCooldowns,
  readSharedAdmissionRetryCooldownMs,
  recordSharedAdmissionRetryCooldown,
};
import {
  AiSdkModelAdapterError,
  ModelErrorSource,
  type ModelErrorSource as ModelErrorSourceType,
} from "./errors.js";
import { retryWaitJitterSpreadMs, type ResolvedAiSdkModelRetryOptions } from "./retry-policy.js";
import { modelStatusContextToLogContext, type ModelStatusContext } from "./runner-status.js";
import { modelFailureAttributionFields } from "./runner-failure-attribution.js";

const MAX_REASONABLE_RETRY_AFTER_MS = 5 * 60_000;
const MAX_TIMER_DELAY_MS = 2_147_483_647;
const RELIABLE_ATTRIBUTION_CONTEXT_KEYS = [
  "errorPhase",
  "exceptionKind",
  "providerCode",
  "providerRequestId",
  "reason",
  "responseBodySummary",
  "responseStatus",
  "retryable",
  "source",
  "statusCode",
] as const;

export class TerminalStreamChunkError extends Error {
  constructor(readonly adapterError: AiSdkModelAdapterError) {
    super(adapterError.message);
    this.name = "TerminalStreamChunkError";
    // The flow-stop wrapper only copies the message, losing the network cause; the public cause must not change the documentation and re-test strategy.
    this.cause = adapterError.cause ?? adapterError;
  }
}

export function calculateRetryDelay(
  retry: ResolvedAiSdkModelRetryOptions,
  attempt: number,
  retryAfterMs?: number,
): number {
  const uncapped = retry.baseDelayMs * retry.backoffFactor ** Math.max(0, attempt - 1);
  const capped = Math.min(uncapped, retry.maxDelayMs);
  // The provider returns a retry-after of anywhere from a few seconds to a few minutes.
  // The previous 60s limit degraded legitimate rate-limit waiting into local short evasion.
  if (isReasonableRetryAfterMs(retryAfterMs, uncapped)) {
    // Add strictly positive bounded jitter (+0..25%, max +5s) so concurrently rate-limited
    // callers never wake at the exact same millisecond and trigger a synchronized 429 storm,
    // while never waking earlier than the provider's Retry-After floor.
    if (!retry.jitter) return retryAfterMs;
    const jittered = retryAfterMs + Math.round(Math.random() * retryWaitJitterSpreadMs(retryAfterMs));
    return Math.min(jittered, Math.max(retryAfterMs, MAX_REASONABLE_RETRY_AFTER_MS));
  }

  if (!retry.jitter || capped === 0) {
    return capped;
  }

  return Math.round(capped * (0.5 + Math.random() * 0.5));
}

/**
 * Combines local retry backoff with a shared admission cooldown (`max(backoffMs, cappedCooldownMs)`).
 * Cooldown only extends a retry wait and is capped at `MAX_REASONABLE_RETRY_AFTER_MS`.
 */
export function applyAdmissionRetryCooldown(backoffMs: number, cooldownMs: number): number {
  if (!(cooldownMs > 0)) return backoffMs;
  return Math.max(backoffMs, Math.min(cooldownMs, MAX_REASONABLE_RETRY_AFTER_MS));
}

/**
 * Resolves the final retry wait by combining local backoff with both the admission port's cooldown
 * (`admission.retryCooldownMs`) and the process-local shared `(providerId, modelId)` cooldown map.
 * When cooldown extends the wait and `jitter` is enabled, appends positive jitter (+0..25%, cap +5s)
 * capped at `MAX_REASONABLE_RETRY_AFTER_MS` to prevent synchronized retry storms.
 */
export function retryDelayWithAdmissionCooldown(input: {
  admission?: ModelRequestAdmission;
  backoffMs: number;
  jitter: boolean;
  statusContext: Pick<ModelStatusContext, "modelId" | "providerId">;
  nowMs?: number;
}): { admissionCooldownMs: number; backoffMs: number; delayMs: number } {
  const model = {
    providerId: String(input.statusContext.providerId),
    modelId: String(input.statusContext.modelId),
  };
  const portCooldownMs = readAdmissionRetryCooldownMs(input.admission, model);
  const sharedCooldownMs = readSharedAdmissionRetryCooldownMs({ ...model, nowMs: input.nowMs });
  const admissionCooldownMs = Math.max(portCooldownMs, sharedCooldownMs);
  const waitMs = applyAdmissionRetryCooldown(input.backoffMs, admissionCooldownMs);
  const delayMs =
    input.jitter && waitMs > input.backoffMs
      ? Math.min(
          waitMs + Math.round(Math.random() * retryWaitJitterSpreadMs(waitMs)),
          MAX_REASONABLE_RETRY_AFTER_MS,
        )
      : waitMs;
  return { admissionCooldownMs, backoffMs: input.backoffMs, delayMs };
}

/** Resolves scheduled retry delay (with shared admission cooldown) and records rate-limit cooldown for peers. */
export function resolveScheduledRetryWait(input: {
  admission?: ModelRequestAdmission;
  attempt: number;
  failure: ClassifiedModelFailure;
  providerResetDelayMs?: number;
  retry: ResolvedAiSdkModelRetryOptions;
  statusContext: Pick<ModelStatusContext, "modelId" | "providerId">;
}): { admissionCooldownMs?: number; backoffMs?: number; delayMs: number; scheduledFailure: ClassifiedModelFailure } {
  const { admission, attempt, failure, providerResetDelayMs, retry, statusContext } = input;
  const resolved =
    providerResetDelayMs !== undefined
      ? { delayMs: providerResetDelayMs, admissionCooldownMs: undefined, backoffMs: undefined }
      : retryDelayWithAdmissionCooldown({
          admission,
          backoffMs: calculateRetryDelay(retry, attempt, failure.retryAfterMs),
          jitter: retry.jitter,
          statusContext,
        });
  if (failure.reason === ModelFailureReason.RateLimited && resolved.delayMs > 0) {
    recordSharedAdmissionRetryCooldown({
      providerId: String(statusContext.providerId),
      modelId: String(statusContext.modelId),
      delayMs: resolved.delayMs,
    });
  }
  const scheduledFailure =
    providerResetDelayMs === undefined ? failure : { ...failure, retryAfterMs: providerResetDelayMs };
  return { ...resolved, scheduledFailure };
}

/** Exact future provider reset reported by this failed response, in milliseconds from now. */
export function providerRateLimitResetDelayMs(input: {
  providerId: string;
  responseHeaders?: Record<string, string>;
  statusCode?: number;
  nowMs?: number;
}): number | undefined {
  if (input.statusCode === undefined || input.statusCode < 400) return undefined;
  const responseHeaders = input.responseHeaders ?? {};
  const shouldRetry = readHeader(responseHeaders, "x-should-retry")?.trim().toLowerCase();
  if (shouldRetry === "false" || shouldRetry === "0") return undefined;

  const nowMs = input.nowMs ?? Date.now();
  let snapshot: ReturnType<typeof parseProviderRateLimitHeaders>;
  try {
    snapshot = parseProviderRateLimitHeaders({
      providerId: input.providerId,
      headers: responseHeaders,
      httpStatus: input.statusCode,
      nowMs,
    });
  } catch {
    return undefined;
  }
  if (!snapshot) return undefined;

  const exhaustedWindows = snapshot.windows.filter(
    (window) => window.remaining === 0 && window.resetAt,
  );
  const hasReportedRemaining = snapshot.windows.some((window) => window.remaining !== undefined);
  let windowsToWaitFor = snapshot.windows;
  if (exhaustedWindows.length > 0) {
    windowsToWaitFor = exhaustedWindows;
  } else if (hasReportedRemaining) {
    windowsToWaitFor = [];
  }
  const resets = [
    snapshot.retryAfterAt,
    ...windowsToWaitFor.map((window) => window.resetAt),
  ]
    .map((value) => (value ? Date.parse(value) : Number.NaN))
    .filter((resetAt) => Number.isFinite(resetAt) && resetAt > nowMs);
  if (resets.length === 0) return undefined;
  return Math.max(...resets) - nowMs;
}

export async function sleep(delayMs: number, abortSignal?: AbortSignal): Promise<void> {
  if (delayMs <= 0) {
    if (abortSignal?.aborted) {
      throw createAbortError(abortSignal);
    }
    return;
  }

  await new Promise<void>((resolve, reject) => {
    if (abortSignal?.aborted) {
      reject(createAbortError(abortSignal));
      return;
    }

    const deadline = performance.now() + delayMs;
    let timeout: ReturnType<typeof setTimeout> | undefined;
    const finish = (action: () => void) => {
      if (timeout !== undefined) clearTimeout(timeout);
      abortSignal?.removeEventListener("abort", onAbort);
      action();
    };
    const onAbort = () => {
      finish(() => reject(createAbortError(abortSignal)));
    };
    const scheduleNextChunk = () => {
      const remaining = deadline - performance.now();
      if (remaining <= 0) {
        finish(resolve);
        return;
      }
      timeout = setTimeout(scheduleNextChunk, Math.min(remaining, MAX_TIMER_DELAY_MS));
    };
    abortSignal?.addEventListener("abort", onAbort, { once: true });
    scheduleNextChunk();
  });
}

export function logRetryDelayDecision(input: {
  admissionCooldownMs?: number;
  attempt: number;
  backoffMs?: number;
  canRetry: boolean;
  delayMs?: number;
  failure: ClassifiedModelFailure;
  logger?: Logger;
  responseHeaders: Record<string, string>;
  statusContext: ModelStatusContext;
}): void {
  // retry-after may be preserved in headers or calculated by any layer of the error integration or delay chain.
  // Record the safe header summary and final wait duration so rate-limit retries are easy to audit.
  const cooldownApplied = input.admissionCooldownMs !== undefined && input.admissionCooldownMs > 0;
  input.logger?.warn("Model retry delay decision inspected", {
    ...modelStatusContextToLogContext(input.statusContext, input.attempt),
    ...(cooldownApplied
      ? { admissionCooldownMs: input.admissionCooldownMs, backoffMs: input.backoffMs }
      : {}),
    canRetry: input.canRetry,
    delayMs: input.delayMs,
    event: "model.retry.delay.resolved",
    nextAttempt: input.canRetry ? input.attempt + 1 : undefined,
    reason: input.failure.reason,
    retryAfterHeader: readHeader(input.responseHeaders, "retry-after"),
    retryAfterMs: input.failure.retryAfterMs,
    retryAfterMsHeader: readHeader(input.responseHeaders, "retry-after-ms"),
    retryAfterSource: retryAfterSource(input.failure.retryAfterMs, input.responseHeaders),
    retryReason: input.failure.retryReason,
    status: input.canRetry ? "waiting" : "failed",
    statusCode: input.failure.statusCode,
    xShouldRetryHeader: readHeader(input.responseHeaders, "x-should-retry"),
  });
}

export function toAdapterError(
  error: unknown,
  failure: ClassifiedModelFailure,
  statusContext: ModelStatusContext,
  attempt: number,
  additionalContext?: Record<string, unknown>,
): AiSdkModelAdapterError {
  const unwrapped = unwrapRetryError(error);
  const providerBusinessError =
    findProviderBusinessError(unwrapped) ?? readMappedAiSdkProviderBusinessError(unwrapped);
  const normalizedContext = {
    attempt,
    maxAttempts: statusContext.maxAttempts,
    modelId: statusContext.modelId,
    ...modelFailureAttributionFields(unwrapped, failure, additionalContext?.errorPhase),
    ...providerBusinessErrorContext(providerBusinessError),
    providerId: statusContext.providerId,
    // Once the error leaves the adapter, the actual protocols and methods of transmission can no longer be recovered; the security facts are retained at the unified boundaries.
    providerKind: statusContext.providerKind,
    reason: failure.reason,
    requestId: statusContext.requestId,
    retryable: failure.retryable,
    // Retry-After only lives in the result and is lost once it leaves the adapter; workflow notification of quota stop.
    // To rely on its resetAt, the text is then brought to the bottom.
    ...(failure.retryAfterMs === undefined ? {} : { retryAfterMs: failure.retryAfterMs }),
    source: modelFailureSource(providerBusinessError ?? error, failure, additionalContext),
    statusCode: failure.statusCode,
    traceId: statusContext.traceId,
    transport: statusContext.transport,
  };

  if (error instanceof AiSdkModelAdapterError) {
    // There is already an adapter error causal reference that may come from reliable evidence closer to the point of failure.
    // Repackaging and using the runner's coarse-grained classification covers it, changing the cause and error identity. Here only the missing reasoning and current request facts are supplemented.
    return error.enrichContext({
      ...error.context,
      ...normalizedContext,
      ...additionalContext,
      ...existingReliableAttributionContext(error.context),
    });
  }

  return new AiSdkModelAdapterError(failure.code, failure.message, {
    cause: error,
    context: {
      ...normalizedContext,
      ...additionalContext,
    },
  });
}

function existingReliableAttributionContext(
  context: Record<string, unknown> | undefined,
): Record<string, unknown> {
  if (!context) return {};

  return Object.fromEntries(
    RELIABLE_ATTRIBUTION_CONTEXT_KEYS.flatMap((key) =>
      context[key] === undefined ? [] : [[key, context[key]]],
    ),
  );
}

function modelFailureSource(
  error: unknown,
  failure: ClassifiedModelFailure,
  additionalContext?: Record<string, unknown>,
): ModelErrorSourceType {
  const reason = failure.reason;
  if (reason === ModelFailureReason.Cancelled) return ModelErrorSource.Runtime;
  if (
    reason === ModelFailureReason.NetworkError ||
    reason === ModelFailureReason.ProxyError ||
    reason === ModelFailureReason.StaleConnection ||
    reason === ModelFailureReason.StreamIdleTimeout ||
    reason === ModelFailureReason.Timeout ||
    reason === ModelFailureReason.TlsError
  ) {
    return ModelErrorSource.Network;
  }

  if (failure.statusCode !== undefined || isProviderBusinessError(error)) {
    return ModelErrorSource.Provider;
  }

  if (failure.code === ModelErrorCode.InvalidModelResponse) {
    return ModelErrorSource.Provider;
  }

  // After the SSE is created and enters the response body, even if the provider has not returned a status/code,
  // There are also clear upper-bound facts; judging only by status/provider error would mistakenly classify such unknown failures as runtime.
  if (
    additionalContext?.streamFailurePhase === "response_body" ||
    additionalContext?.errorPhase === "response" ||
    additionalContext?.errorPhase === "stream" ||
    additionalContext?.errorPhase === "parse"
  ) {
    return ModelErrorSource.Provider;
  }

  // invalid_request/unknown also covers local configuration tests before the request and provider response failures.
  // Only by reason does it also flag errors not yet sent in the web request to the provider. This lacks runtime evidence.
  if (
    reason === ModelFailureReason.InvalidRequest ||
    reason === ModelFailureReason.ProviderNotConfigured ||
    reason === ModelFailureReason.Unknown
  ) {
    return ModelErrorSource.Runtime;
  }

  return ModelErrorSource.Provider;
}

function isReasonableRetryAfterMs(
  value: number | undefined,
  exponentialDelayMs: number,
): value is number {
  return (
    value !== undefined &&
    Number.isFinite(value) &&
    value >= 0 &&
    (value <= MAX_REASONABLE_RETRY_AFTER_MS || value < exponentialDelayMs)
  );
}

function retryAfterSource(
  retryAfterMs: number | undefined,
  headers: Record<string, string>,
): string {
  const xShouldRetry = readHeader(headers, "x-should-retry")?.trim().toLowerCase();
  if (xShouldRetry === "false" || xShouldRetry === "0") {
    return "blocked_by_x_should_retry";
  }
  if (retryAfterMs !== undefined) {
    return "provider_header";
  }
  if (readHeader(headers, "retry-after-ms") !== undefined || readHeader(headers, "retry-after")) {
    return "header_unparsed_or_ignored";
  }
  return "missing";
}

function readHeader(headers: Record<string, string>, name: string): string | undefined {
  const normalizedName = name.toLowerCase();
  return Object.entries(headers).find(([key]) => key.toLowerCase() === normalizedName)?.[1];
}

function createAbortError(abortSignal?: AbortSignal): Error {
  const reason = abortSignal?.reason;
  if (reason instanceof Error) {
    return reason;
  }
  const error = new Error("The model request was cancelled.");
  error.name = "AbortError";
  return error;
}

function providerBusinessErrorContext(error: unknown): Record<string, unknown> | undefined {
  if (!isProviderBusinessError(error)) {
    return undefined;
  }

  return {
    providerCode: error.providerCode,
    providerRequestId: error.providerRequestId,
    responseBodySummary: error.responseBodySummary,
    responseStatus: error.responseStatus,
  };
}
