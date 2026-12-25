import type {
  ModelRequestAdmission,
  ModelRequestAdmissionTicket,
  ModelRequestTarget,
} from "@orvlet/contracts";

/**
 * A single admission attempt.
 *
 * On every attempt, runner calls `admitAttempt` **before sending** and sends the request only after receiving the ticket; when an attempt ends (success,
 * failure, drop, consumer) the flow calls `release` early — skipping sleep needs no ticket, so the process-level cap
 * bounds the number of in-flight requests the provider actually sees. The ticket is also the attempt state event:
 * `publishModelStatus` reports it (see also `statusPublishOptions`), the governor determines the outcome, and `release` merely closes it out.
 *
 * When no `modelRequestAdmission` is configured, a no-op implementation is returned: call sites need no changes; runner behavior is literally unchanged.
 */
export interface AttemptAdmission {
  /** Admission ticket; the request is absent when the port has no admission (in that case, publish does not reverse). */
  readonly ticket?: ModelRequestAdmissionTicket;
  /** restoring slots; idempotent(s) finally, and the "evacuation" sleep "before" will be changed in both places. */
  release(): void;
}

const NO_ADMISSION: AttemptAdmission = { release() {} };
const MAX_SHARED_COOLDOWN_MS = 5 * 60_000;
const MAX_SHARED_COOLDOWN_BUCKETS = 512;
const sharedAdmissionCooldownUntilMs = new Map<string, number>();

function sharedCooldownBucketKey(providerId: string, modelId: string): string {
  return `${providerId}\u0000${modelId}`;
}

/**
 * Records a shared rate-limit cooldown deadline for a `(providerId, modelId)` bucket so concurrent
 * subagents and workflows retrying the same bucket wait past the active cooldown window.
 */
export function recordSharedAdmissionRetryCooldown(input: {
  providerId: string;
  modelId: string;
  delayMs: number;
  nowMs?: number;
}): void {
  if (!Number.isFinite(input.delayMs) || input.delayMs <= 0) return;
  const nowMs = input.nowMs ?? Date.now();
  const clampedDelayMs = Math.min(input.delayMs, MAX_SHARED_COOLDOWN_MS);
  const untilMs = nowMs + clampedDelayMs;
  const key = sharedCooldownBucketKey(input.providerId, input.modelId);
  const existing = sharedAdmissionCooldownUntilMs.get(key);
  if (existing !== undefined && existing >= untilMs) return;

  if (
    !sharedAdmissionCooldownUntilMs.has(key) &&
    sharedAdmissionCooldownUntilMs.size >= MAX_SHARED_COOLDOWN_BUCKETS
  ) {
    for (const [bucketKey, deadline] of sharedAdmissionCooldownUntilMs) {
      if (deadline <= nowMs) sharedAdmissionCooldownUntilMs.delete(bucketKey);
    }
    if (sharedAdmissionCooldownUntilMs.size >= MAX_SHARED_COOLDOWN_BUCKETS) {
      const oldestKey = sharedAdmissionCooldownUntilMs.keys().next().value;
      if (oldestKey !== undefined) sharedAdmissionCooldownUntilMs.delete(oldestKey);
    }
  }
  sharedAdmissionCooldownUntilMs.set(key, untilMs);
}

/** Reads the remaining shared cooldown (in ms) for a `(providerId, modelId)` bucket. */
export function readSharedAdmissionRetryCooldownMs(input: {
  providerId: string;
  modelId: string;
  nowMs?: number;
}): number {
  const key = sharedCooldownBucketKey(input.providerId, input.modelId);
  const untilMs = sharedAdmissionCooldownUntilMs.get(key);
  if (untilMs === undefined) return 0;
  const nowMs = input.nowMs ?? Date.now();
  const remaining = untilMs - nowMs;
  if (remaining <= 0) {
    sharedAdmissionCooldownUntilMs.delete(key);
    return 0;
  }
  return Math.min(remaining, MAX_SHARED_COOLDOWN_MS);
}

/** Clears all shared process-local admission retry cooldown entries (for tests and resets). */
export function clearSharedAdmissionRetryCooldowns(): void {
  sharedAdmissionCooldownUntilMs.clear();
}

/**
 * Reads the remaining retry cooldown (in ms) reported by the admission port for a provider/model
 * bucket. Returns 0 when absent, unimplemented, non-finite, or non-positive.
 */
export function readAdmissionRetryCooldownMs(
  admission: ModelRequestAdmission | undefined,
  model: ModelRequestTarget,
): number {
  const value = admission?.retryCooldownMs?.({ model });
  return value !== undefined && Number.isFinite(value) && value > 0 ? value : 0;
}

/**
 * Wait for admission. First try the synchronous fast path `tryAcquire`; otherwise queue via `acquire`, with `onQueued` / `onAdmitted`
 * at both ends (runner maps these to `model_request_queued` / `model_request_admitted`). There is no fast path for
 * "return to the queue" and "release immediately", so do not fall back. When rejected, `signal` is aborted (using `signal.reason`, the same
 * abort error form as `sleep`, which the caller classifies as cancelled).
 */
export async function admitAttempt(input: {
  admission?: ModelRequestAdmission;
  model: ModelRequestTarget;
  signal?: AbortSignal;
  onQueued?: () => Promise<void>;
  onAdmitted?: (queuedMs: number) => Promise<void>;
}): Promise<AttemptAdmission> {
  if (input.admission === undefined) return NO_ADMISSION;
  const hasFastPath = typeof input.admission.tryAcquire === "function";
  let ticket = hasFastPath ? input.admission.tryAcquire!({ model: input.model }) : undefined;
  if (ticket === undefined) {
    const queuedAt = Date.now();
    if (hasFastPath) await input.onQueued?.();
    ticket = await input.admission.acquire({
      model: input.model,
      ...(input.signal === undefined ? {} : { signal: input.signal }),
    });
    if (hasFastPath) await input.onAdmitted?.(Date.now() - queuedAt);
  }
  let released = false;
  return {
    ticket,
    release() {
      if (released) return;
      released = true;
      ticket.release();
    },
  };
}
