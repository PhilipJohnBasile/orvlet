import type { ModelEndpointLease, ModelEndpointLeaseOutcome } from "@orvlet/contracts";
import { ModelErrorCode } from "@orvlet/contracts";
import { AiSdkModelAdapterError } from "./errors.js";
import { getHttpResponseStatus, getStatusCode, isAbortFailure } from "./failure-inspection.js";
import type { AiSdkModelTextRequest } from "./runner-runtime.js";

export interface EndpointLeaseScope {
  readonly request: AiSdkModelTextRequest;
  /**
   * Reports the logical request's end once; later calls and requests without a lease are no-ops.
   * `delivered`: the stream had already delivered content when it failed.
   */
  finish(error?: unknown, delivered?: boolean): Promise<void>;
}

/**
 * One logical model request holds at most one local endpoint lease (specs/ollama-endpoint-pools.md,
 * "Pool routing"): every later attempt names the lease it already holds, so the Host binds the same
 * endpoint or fails the request, never another endpoint. The outcome is reported exactly once after
 * the last attempt, whatever ended the request.
 */
export function createEndpointLeaseScope(
  request: AiSdkModelTextRequest,
  providerId: string,
): EndpointLeaseScope {
  const refresh = request.refreshRuntimeHeadersBeforeAttempt;
  if (!refresh) return { request, finish: async () => undefined };
  let lease: ModelEndpointLease | undefined;
  let finished = false;
  const scoped: AiSdkModelTextRequest = {
    ...request,
    refreshRuntimeHeadersBeforeAttempt: async (input) => {
      const result = await refresh({
        ...input,
        ...(lease ? { endpointLease: { leaseId: lease.leaseId } } : {}),
      });
      if (result.endpointLease) lease = result.endpointLease;
      return result;
    },
  };
  return {
    request: scoped,
    async finish(error, delivered = false) {
      if (finished || !lease || !request.releaseEndpointLease) return;
      finished = true;
      const held = lease;
      const outcome = classifyEndpointLeaseOutcome(error, request.abortSignal, delivered);
      const retryAfterMs = outcome === "rate-limited" ? readRetryAfterMs(error) : undefined;
      await request.releaseEndpointLease({
        providerId,
        leaseId: held.leaseId,
        outcome,
        ...(retryAfterMs === undefined ? {} : { retryAfterMs }),
      });
    },
  };
}

/** The pool's view of how the logical request ended; a key that the endpoint rejects is not a health fault. */
export function classifyEndpointLeaseOutcome(
  error: unknown,
  abortSignal?: AbortSignal,
  delivered = false,
): ModelEndpointLeaseOutcome {
  if (error === undefined) return "success";
  // A client abort is the user's choice, not an upstream fault, even mid-stream.
  if (isAbortFailure(error, abortSignal)) return "cancelled";
  const outcome = classifyFailure(error);
  // After content reached the caller the turn is incomplete and is never replayed elsewhere.
  return delivered && (outcome === "transient-failure" || outcome === "rate-limited") ? "partial-stream-failure" : outcome;
}

function classifyFailure(error: unknown): ModelEndpointLeaseOutcome {
  const status = getHttpResponseStatus(error) ?? getStatusCode(error);
  if (error instanceof AiSdkModelAdapterError) {
    if (error.code === ModelErrorCode.ModelRequestCancelled) return "cancelled";
    if (error.code === ModelErrorCode.ModelRateLimited) return "rate-limited";
    if (error.code === ModelErrorCode.ModelRequestAuthMissing) return "authentication-failure";
  }
  if (status === 401 || status === 403) return "authentication-failure";
  if (status === 429) return "rate-limited";
  return "transient-failure";
}

function readRetryAfterMs(error: unknown): number | undefined {
  const value = (error as { retryAfterMs?: unknown } | null)?.retryAfterMs ??
    (error as { context?: { retryAfterMs?: unknown } } | null)?.context?.retryAfterMs;
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? Math.round(value) : undefined;
}
