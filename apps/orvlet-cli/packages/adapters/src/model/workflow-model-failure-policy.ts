/**
 * Workflow policy for model-side failures.
 *
 * The classifier (failure-classifier.ts) answers "should the main conversation retry
 * automatically?". This table answers a different question: "should the workflow stop and ask a
 * person?". Workflow sub-agents and tool-side requests have no retry cap (`modelRetryBudget` is
 * unbounded), so only failures that certainly need a person are worth stopping the run for.
 * Everything else, including unknown codes, TLS errors and 5xx responses, is retried internally
 * and relies on the stall notification to escape.
 *
 * The runner's per-attempt retry gate and the bootstrap driver (stopRun / askFailed) share the
 * same function with the same input, so a failure the runner retries never reaches the driver as
 * a stop, and a failure the runner stops on is judged a stop by the driver too.
 */

import { ModelErrorCode, ModelFailureReason } from "@orvlet/contracts";
import type { ClassifiedModelFailure } from "./failure-classifier.js";
import { isRetryableFailure } from "./failure-classifier.js";
import type { ModelRetryBudget } from "@orvlet/contracts";
import { isUnboundedRetryBudget } from "./retry-budget.js";

/** Key for `ProviderStop`: selects the notification text (it is not derived from the reason). */
export type WorkflowProviderStopKind =
  | "auth"
  | "not_configured"
  | "model_unavailable"
  | "invalid_request"
  | "quota"
  | "other";

/**
 * Provider codes that stop a workflow as a quota problem. This set is maintained separately from
 * TERMINAL_RATE_LIMIT_MAPPING in failure-provider-business-codes.ts on purpose: that table decides
 * that the main conversation must not retry automatically, while this one decides that a workflow
 * stops and waits until quota is restored or topped up. Opaque numeric vendor codes are not
 * listed because their meaning differs between providers.
 */
export const WORKFLOW_QUOTA_PROVIDER_CODES: ReadonlySet<string> = new Set([
  "insufficient_quota",
  "credit_balance_exhausted",
  "organization_spend_limit_exceeded",
  "project_spend_limit_exceeded",
  "organization_usage_limit_exceeded",
  "exceeded_current_quota_error",
]);

/** ModelErrorCodes meaning "provider unavailable or unconfigured" (the reason is not always provider_not_configured). */
const NOT_CONFIGURED_ERROR_CODES: ReadonlySet<string> = new Set([
  ModelErrorCode.ProviderNotFound,
  ModelErrorCode.ProviderNotConfigured,
  ModelErrorCode.ModelConfigMissing,
  ModelErrorCode.InvalidModelSelection,
  ModelErrorCode.ModelRequestAuthMissing,
]);

export type WorkflowModelFailurePolicy =
  | { decision: "retry" }
  | { decision: "stop"; kind: WorkflowProviderStopKind }
  /** Only failures after core compaction arrive here: the node fails with `ContextLimit`, which a script can catch; uncaught, it errors. */
  | { decision: "context_exceeded" }
  | { decision: "cancelled" };

/**
 * Input is the classifier result (only code, reason and retryable are read) plus the provider
 * business code. Order matters: cancellation first (it is not an error); quota is judged by the
 * provider code before the reason, because a quota code can carry an invalid_request reason; the
 * rest is judged by reason and code. Anything not matched is retried.
 */
export function resolveWorkflowModelFailurePolicy(
  failure: Pick<ClassifiedModelFailure, "code" | "reason" | "retryable">,
  providerCode: string | undefined,
): WorkflowModelFailurePolicy {
  if (failure.reason === ModelFailureReason.Cancelled) return { decision: "cancelled" };
  if (providerCode !== undefined && WORKFLOW_QUOTA_PROVIDER_CODES.has(providerCode)) {
    return { decision: "stop", kind: "quota" };
  }
  if (failure.reason === ModelFailureReason.AuthFailed) return { decision: "stop", kind: "auth" };
  if (
    failure.reason === ModelFailureReason.ProviderNotConfigured ||
    NOT_CONFIGURED_ERROR_CODES.has(failure.code)
  ) {
    return { decision: "stop", kind: "not_configured" };
  }
  if (failure.code === ModelErrorCode.ModelNotFound) {
    return { decision: "stop", kind: "model_unavailable" };
  }
  if (failure.reason === ModelFailureReason.ContextExceeded)
    return { decision: "context_exceeded" };
  // "Invalid request" means the provider rejected the request (for example HTTP 400/422).
  // `invalid_model_response` is also classified as invalid_request, but it is a failure to parse the
  // response, so asking again may succeed and it is retried.
  if (
    failure.reason === ModelFailureReason.InvalidRequest &&
    failure.code !== ModelErrorCode.InvalidModelResponse
  ) {
    return { decision: "stop", kind: "invalid_request" };
  }
  return { decision: "retry" };
}

/**
 * Retry gate used by the runner. With a bounded budget it reads the classifier's `retryable`
 * as before (the main conversation is unchanged). With an unbounded (workflow) budget it reads the
 * policy table: `retry` may retry, `stop` and `context_exceeded` may not. Callers short-circuit
 * cancellation before reaching this function (both runner call sites do).
 */
export function retryAllowedByFailurePolicy(
  failure: ClassifiedModelFailure,
  retryBudget: ModelRetryBudget | undefined,
  providerCode: string | undefined,
): boolean {
  if (!isUnboundedRetryBudget(retryBudget)) return isRetryableFailure(failure);
  return resolveWorkflowModelFailurePolicy(failure, providerCode).decision === "retry";
}

/** What the driver reads from an adapter error: the policy decision plus the fields `ProviderStopDetails` needs. */
export interface WorkflowModelFailureInspection {
  policy: WorkflowModelFailurePolicy;
  /** A contracts `ModelFailureReason` value. */
  reason: string;
  providerCode?: string;
  providerId?: string;
  modelId?: string;
  /** The adapter error message (for business errors, the provider's original text). */
  rawMessage?: string;
  /** Quota reset time derived from the provider's Retry-After (epoch ms). */
  resetAt?: number;
}

/**
 * Reads an adapter error by shape (`AiSdkModelAdapterError`: `name` + `context.reason` ...), either
 * directly or one `cause` level down. Shape matching is used because bootstrap and adapters may
 * load two copies of the class from different dist builds. Returns undefined for errors that are
 * not model-layer errors (the driver keeps treating those as DriverError).
 */
export function inspectWorkflowModelFailure(
  error: unknown,
): WorkflowModelFailureInspection | undefined {
  const direct = readAdapterError(error);
  const found =
    direct ?? readAdapterError((error as { cause?: unknown } | undefined)?.cause ?? undefined);
  if (found === undefined) return undefined;
  const { context, code, message } = found;
  const reason = stringValue(context.reason);
  if (reason === undefined) return undefined;
  const providerCode = codeValue(context.providerCode);
  const policy = resolveWorkflowModelFailurePolicy(
    {
      code: code as ClassifiedModelFailure["code"],
      reason: reason as ClassifiedModelFailure["reason"],
      retryable: context.retryable === true,
    },
    providerCode,
  );
  const retryAfterMs = context.retryAfterMs;
  const inspection: WorkflowModelFailureInspection = { policy, reason };
  if (providerCode !== undefined) inspection.providerCode = providerCode;
  const providerId = stringValue(context.providerId);
  if (providerId !== undefined) inspection.providerId = providerId;
  const modelId = stringValue(context.modelId);
  if (modelId !== undefined) inspection.modelId = modelId;
  if (message.length > 0) inspection.rawMessage = message;
  if (
    policy.decision === "stop" &&
    policy.kind === "quota" &&
    typeof retryAfterMs === "number" &&
    Number.isFinite(retryAfterMs) &&
    retryAfterMs > 0
  ) {
    inspection.resetAt = Date.now() + retryAfterMs;
  }
  return inspection;
}

function readAdapterError(
  error: unknown,
): { context: Record<string, unknown>; code: string; message: string } | undefined {
  if (typeof error !== "object" || error === null) return undefined;
  const candidate = error as {
    name?: unknown;
    code?: unknown;
    context?: unknown;
    message?: unknown;
  };
  if (candidate.name !== "AiSdkModelAdapterError") return undefined;
  const context =
    typeof candidate.context === "object" && candidate.context !== null
      ? (candidate.context as Record<string, unknown>)
      : {};
  return {
    context,
    code: typeof candidate.code === "string" ? candidate.code : "",
    message: typeof candidate.message === "string" ? candidate.message : "",
  };
}

function stringValue(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

/** A provider business code may be a number (as sent) or a string; normalize it to a string key. */
function codeValue(value: unknown): string | undefined {
  if (typeof value === "number" && Number.isFinite(value)) return String(Math.trunc(value));
  return stringValue(value);
}
