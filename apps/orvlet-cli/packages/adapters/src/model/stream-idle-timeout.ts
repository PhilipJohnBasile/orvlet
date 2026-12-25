import { DEFAULT_MODEL_STREAM_IDLE_TIMEOUT_MS } from "@orvlet/contracts";

export { DEFAULT_MODEL_STREAM_IDLE_TIMEOUT_MS } from "@orvlet/contracts";

const MODEL_STREAM_IDLE_TIMEOUT_RETRY_INCREMENT_MS = 30_000;
const ADAPTIVE_PREFILL_BASE_PROMPT_TOKENS = 100_000;
const ADAPTIVE_PREFILL_MS_PER_100K_TOKENS = 60_000;
const ADAPTIVE_PREFILL_MAX_BONUS_MS = 480_000;
const ADAPTIVE_HIGH_EFFORT_FIRST_BYTE_BONUS_MS = 90_000;
const ADAPTIVE_MAX_EFFORT_FIRST_BYTE_BONUS_MS = 180_000;
const ADAPTIVE_HIGH_EFFORT_MID_STREAM_BONUS_MS = 60_000;
const ADAPTIVE_MAX_EFFORT_MID_STREAM_BONUS_MS = 120_000;

export const ADAPTIVE_STREAM_IDLE_MAX_PREFILL_TIMEOUT_MS = 1_200_000;
export const ADAPTIVE_STREAM_IDLE_MAX_MID_STREAM_TIMEOUT_MS = 900_000;

export interface AdaptiveStreamIdleTimeoutOptions {
  baseTimeoutMs?: number;
  retryNumber?: number;
  /** Estimated or provider-reported input prompt tokens for first-byte prefill scaling. */
  promptTokens?: number;
  /** Requested reasoning effort (`low`, `medium`, `high`, `max`, `xhigh`, etc.). */
  reasoningEffort?: string;
  /** Optional explicit base for mid-stream chunk waits (defaults to baseTimeoutMs). */
  midStreamBaseTimeoutMs?: number;
  /** Hard upper cap for first-byte prefill timeout (default 1,200,000 ms). */
  maxPrefillTimeoutMs?: number;
  /** Hard upper cap for mid-stream inter-chunk idle timeout (default 900,000 ms). */
  maxMidStreamTimeoutMs?: number;
}

export interface AdaptiveStreamIdleTimeoutPlan {
  /** Idle timeout before the first provider event arrives (prefill TTFT + initial reasoning). */
  firstByteTimeoutMs: number;
  /** Idle timeout between subsequent chunks after streaming has started. */
  midStreamTimeoutMs: number;
  /** First-byte prefill headroom added for large prompts (ms). */
  prefillBonusMs: number;
  /** First-byte reasoning-effort headroom added for high/max effort (ms). */
  effortBonusMs: number;
  /** Retry headroom added (`retryNumber * 30_000 ms`). */
  retryBonusMs: number;
}

export function resolveModelStreamIdleTimeoutMs(options: {
  baseTimeoutMs?: number;
  retryNumber?: number;
}): number {
  const baseTimeoutMs =
    options.baseTimeoutMs === undefined || !Number.isFinite(options.baseTimeoutMs)
      ? DEFAULT_MODEL_STREAM_IDLE_TIMEOUT_MS
      : options.baseTimeoutMs;
  if (baseTimeoutMs <= 0) {
    return baseTimeoutMs;
  }

  const retryNumber =
    options.retryNumber === undefined || !Number.isFinite(options.retryNumber)
      ? 0
      : Math.max(0, Math.floor(options.retryNumber));
  return baseTimeoutMs + retryNumber * MODEL_STREAM_IDLE_TIMEOUT_RETRY_INCREMENT_MS;
}

/**
 * Separates first-byte prefill waiting (TTFT on 500K-1M prompts + high/max reasoning effort)
 * from mid-stream inter-chunk idle waits while capping both to safe upper bounds.
 */
export function resolveAdaptiveStreamIdleTimeoutMs(
  options: AdaptiveStreamIdleTimeoutOptions = {},
): AdaptiveStreamIdleTimeoutPlan {
  const baseTimeoutMs = resolveModelStreamIdleTimeoutMs({
    baseTimeoutMs: options.baseTimeoutMs,
    retryNumber: 0,
  });
  if (baseTimeoutMs <= 0) {
    return {
      firstByteTimeoutMs: baseTimeoutMs,
      midStreamTimeoutMs: baseTimeoutMs,
      prefillBonusMs: 0,
      effortBonusMs: 0,
      retryBonusMs: 0,
    };
  }

  const retryNumber =
    options.retryNumber === undefined || !Number.isFinite(options.retryNumber)
      ? 0
      : Math.max(0, Math.floor(options.retryNumber));
  const retryBonusMs = retryNumber * MODEL_STREAM_IDLE_TIMEOUT_RETRY_INCREMENT_MS;

  // Scale adaptive bonuses down proportionally when a caller explicitly specifies a short base
  // timeout (e.g., deterministic unit tests) so small custom timeouts are never inflated by minutes.
  const bonusScale = Math.min(1, baseTimeoutMs / DEFAULT_MODEL_STREAM_IDLE_TIMEOUT_MS);

  const promptTokens =
    options.promptTokens !== undefined && Number.isFinite(options.promptTokens) && options.promptTokens > 0
      ? options.promptTokens
      : 0;
  const rawPrefillBonusMs =
    promptTokens > ADAPTIVE_PREFILL_BASE_PROMPT_TOKENS
      ? Math.min(
          ADAPTIVE_PREFILL_MAX_BONUS_MS,
          Math.round(
            ((promptTokens - ADAPTIVE_PREFILL_BASE_PROMPT_TOKENS) / 100_000) *
              ADAPTIVE_PREFILL_MS_PER_100K_TOKENS,
          ),
        )
      : 0;
  const prefillBonusMs = Math.round(rawPrefillBonusMs * bonusScale);

  const normalizedEffort = options.reasoningEffort?.trim().toLowerCase();
  const isMaxEffort =
    normalizedEffort === "max" || normalizedEffort === "xhigh" || normalizedEffort === "extra_high";
  const isHighEffort = normalizedEffort === "high";
  const effortBonusMs = Math.round(
    (isMaxEffort
      ? ADAPTIVE_MAX_EFFORT_FIRST_BYTE_BONUS_MS
      : isHighEffort
        ? ADAPTIVE_HIGH_EFFORT_FIRST_BYTE_BONUS_MS
        : 0) * bonusScale,
  );
  const midStreamEffortBonusMs = Math.round(
    (isMaxEffort
      ? ADAPTIVE_MAX_EFFORT_MID_STREAM_BONUS_MS
      : isHighEffort
        ? ADAPTIVE_HIGH_EFFORT_MID_STREAM_BONUS_MS
        : 0) * bonusScale,
  );

  const midStreamBase =
    options.midStreamBaseTimeoutMs !== undefined &&
    Number.isFinite(options.midStreamBaseTimeoutMs) &&
    options.midStreamBaseTimeoutMs > 0
      ? options.midStreamBaseTimeoutMs
      : baseTimeoutMs;
  const maxPrefillCap =
    options.maxPrefillTimeoutMs !== undefined &&
    Number.isFinite(options.maxPrefillTimeoutMs) &&
    options.maxPrefillTimeoutMs > 0
      ? options.maxPrefillTimeoutMs
      : ADAPTIVE_STREAM_IDLE_MAX_PREFILL_TIMEOUT_MS;
  const maxMidStreamCap =
    options.maxMidStreamTimeoutMs !== undefined &&
    Number.isFinite(options.maxMidStreamTimeoutMs) &&
    options.maxMidStreamTimeoutMs > 0
      ? options.maxMidStreamTimeoutMs
      : ADAPTIVE_STREAM_IDLE_MAX_MID_STREAM_TIMEOUT_MS;

  const effectivePrefillCap = Math.max(baseTimeoutMs, maxPrefillCap);
  const effectiveMidStreamCap = Math.max(midStreamBase, maxMidStreamCap);

  const firstByteTimeoutMs = Math.min(
    effectivePrefillCap,
    baseTimeoutMs + retryBonusMs + prefillBonusMs + effortBonusMs,
  );
  const midStreamTimeoutMs = Math.min(
    effectiveMidStreamCap,
    midStreamBase + retryBonusMs + midStreamEffortBonusMs,
  );

  return {
    firstByteTimeoutMs,
    midStreamTimeoutMs,
    prefillBonusMs,
    effortBonusMs,
    retryBonusMs,
  };
}

class ModelStreamIdleTimeoutError extends Error {
  readonly code = "MODEL_STREAM_IDLE_TIMEOUT";
  readonly idleMs: number;
  readonly timeoutMs: number;

  constructor(options: { idleMs: number; timeoutMs: number }) {
    super(`Model stream stalled: no event received for ${options.timeoutMs}ms.`);
    this.name = "ModelStreamIdleTimeoutError";
    this.idleMs = options.idleMs;
    this.timeoutMs = options.timeoutMs;
  }
}

export function isModelStreamIdleTimeoutError(
  error: unknown,
): error is ModelStreamIdleTimeoutError {
  if (error instanceof ModelStreamIdleTimeoutError) {
    return true;
  }

  if (error === null || typeof error !== "object") {
    return false;
  }

  const record = error as Record<string, unknown>;
  return (
    record.code === "MODEL_STREAM_IDLE_TIMEOUT" || record.name === "ModelStreamIdleTimeoutError"
  );
}

interface LinkedAbortController {
  controller: AbortController;
  signal: AbortSignal;
  cleanup(): void;
}

export function createLinkedAbortController(parentSignal?: AbortSignal): LinkedAbortController {
  const controller = new AbortController();

  if (!parentSignal) {
    return {
      controller,
      signal: controller.signal,
      cleanup() {},
    };
  }

  if (parentSignal.aborted) {
    controller.abort(parentSignal.reason);
    return {
      controller,
      signal: controller.signal,
      cleanup() {},
    };
  }

  const abortFromParent = () => {
    if (!controller.signal.aborted) {
      controller.abort(parentSignal.reason);
    }
  };
  parentSignal.addEventListener("abort", abortFromParent, { once: true });

  return {
    controller,
    signal: controller.signal,
    cleanup() {
      parentSignal.removeEventListener("abort", abortFromParent);
    },
  };
}

export async function readNextWithStreamIdleTimeout<T>(
  iterator: AsyncIterator<T>,
  options: {
    abortController: AbortController;
    onTimeout?: (error: ModelStreamIdleTimeoutError) => void | Promise<void>;
    timeoutMs: number;
  },
): Promise<IteratorResult<T>> {
  if (!Number.isFinite(options.timeoutMs) || options.timeoutMs <= 0) {
    return iterator.next();
  }

  const readStartedAt = Date.now();
  let timeout: ReturnType<typeof setTimeout> | undefined;
  let removeAbortListener: (() => void) | undefined;
  let timedOut = false;
  let timeoutError: ModelStreamIdleTimeoutError | undefined;
  const timeoutPromise = new Promise<never>((_, reject) => {
    timeout = setTimeout(() => {
      if (options.abortController.signal.aborted) {
        reject(options.abortController.signal.reason ?? new Error("Model stream aborted."));
        return;
      }
      timedOut = true;
      timeoutError = new ModelStreamIdleTimeoutError({
        idleMs: Math.max(0, Date.now() - readStartedAt),
        timeoutMs: options.timeoutMs,
      });
      options.abortController.abort(timeoutError);
      reject(timeoutError);
    }, options.timeoutMs);
  });
  const abortPromise = new Promise<never>((_, reject) => {
    const signal = options.abortController.signal;
    const rejectAbort = () => {
      reject(signal.reason ?? new Error("Model stream aborted."));
    };
    if (signal.aborted) {
      rejectAbort();
      return;
    }
    // Stop Button will be abort current model request; if the bottom provider Not to give iterator.next()
    // Return immediately, here you must initially end waiting, otherwise UI It will always come idle timeout.
    signal.addEventListener("abort", rejectAbort, { once: true });
    removeAbortListener = () => signal.removeEventListener("abort", rejectAbort);
  });

  try {
    return await Promise.race([iterator.next(), timeoutPromise, abortPromise]);
  } catch (error) {
    if (!timedOut) {
      throw error;
    }

    const idleError =
      timeoutError ??
      new ModelStreamIdleTimeoutError({
        idleMs: Math.max(0, Date.now() - readStartedAt),
        timeoutMs: options.timeoutMs,
      });
    await options.onTimeout?.(idleError);
    throw idleError;
  } finally {
    if (timeout) {
      clearTimeout(timeout);
    }
    removeAbortListener?.();
  }
}
