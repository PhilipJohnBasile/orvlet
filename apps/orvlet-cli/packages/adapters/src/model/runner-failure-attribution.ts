import {
  ModelFailureReason,
  type ModelApiErrorPhase,
  type ModelFailureExceptionKind,
} from "@orvlet/contracts";
import { APICallError } from "ai";
import {
  findProviderBusinessError,
  inspectProviderFailure,
  type ClassifiedModelFailure,
} from "./failure-classifier.js";
import { getResponseHeaders } from "./failure-inspection.js";

const MODEL_API_ERROR_PHASES = new Set<ModelApiErrorPhase>([
  "prepare",
  "configuration",
  "connect",
  "response",
  "stream",
  "parse",
  "validation",
  "unhandled",
]);

export function readModelFailureErrorPhase(error: unknown): ModelApiErrorPhase | undefined {
  if (!error || typeof error !== "object") return undefined;
  const context = (error as { context?: unknown }).context;
  if (!context || typeof context !== "object") return undefined;
  const errorPhase = (context as { errorPhase?: unknown }).errorPhase;
  return typeof errorPhase === "string" &&
    MODEL_API_ERROR_PHASES.has(errorPhase as ModelApiErrorPhase)
    ? (errorPhase as ModelApiErrorPhase)
    : undefined;
}

export function modelFailureAttributionFields(
  error: unknown,
  failure: ClassifiedModelFailure,
  errorPhase: unknown,
): {
  errorPhase?: ModelApiErrorPhase;
  exceptionKind: ModelFailureExceptionKind;
  providerRequestId?: string;
} {
  // model status Although the original type and phase of abnormality is recorded, the final ErrorPayload have lost these facts;
  // Here only the low base category can be retained, to avoid provider Customized unusual names bring to the wrong load.
  return {
    ...(typeof errorPhase === "string" &&
    MODEL_API_ERROR_PHASES.has(errorPhase as ModelApiErrorPhase)
      ? { errorPhase: errorPhase as ModelApiErrorPhase }
      : {}),
    exceptionKind: classifyModelFailureExceptionKind(error, failure),
    ...withHeaderRequestId(error, {}),
  };
}

function classifyModelFailureExceptionKind(
  error: unknown,
  failure: ClassifiedModelFailure,
): ModelFailureExceptionKind {
  const transportFailure =
    failure.reason === ModelFailureReason.NetworkError ||
    failure.reason === ModelFailureReason.ProxyError ||
    failure.reason === ModelFailureReason.StaleConnection ||
    failure.reason === ModelFailureReason.StreamIdleTimeout ||
    failure.reason === ModelFailureReason.Timeout ||
    failure.reason === ModelFailureReason.TlsError;
  if (transportFailure) return "transport";
  if (findProviderBusinessError(error)) return "provider_business";
  if (APICallError.isInstance(error)) return "api_call";

  const name = errorName(error);
  if (name === "AiSdkModelAdapterError" || name === "ModelProtocolError") return "protocol";
  if (name === "TypeError") return "type_error";
  if (name && /validation|zod|parseerror|jsonparse/iu.test(name)) return "validation";
  return "generic";
}

function errorName(error: unknown): string | undefined {
  if (error instanceof Error) return error.name || error.constructor.name;
  if (!error || typeof error !== "object") return undefined;
  const name = (error as { name?: unknown }).name;
  return typeof name === "string" && name.trim() ? name.trim() : undefined;
}

export function modelFailureStatusFields(
  error: unknown,
  failure: ClassifiedModelFailure,
  errorPhase: ModelApiErrorPhase,
): {
  errorCode: ClassifiedModelFailure["code"];
  errorPhase: ModelApiErrorPhase;
  exceptionType?: string;
  providerErrorCode?: string;
  providerErrorMessage?: string;
  providerRequestId?: string;
  retryAfterMs?: number;
} {
  const inspected = inspectProviderFailure(error);
  // A provider that put its id in a response header (`x-request-id`) and not in the error body still has one (row 2408).
  const headerId = inspected.providerRequestId ? undefined : providerRequestIdFromHeaders(getResponseHeaders(error) ?? {});
  return {
    errorCode: failure.code,
    errorPhase,
    exceptionType: exceptionType(error),
    retryAfterMs: failure.retryAfterMs,
    ...inspected,
    ...(headerId ? { providerRequestId: headerId } : {}),
  };
}

// A provider that rejects a request still names it in a response header; the body may not.
function withHeaderRequestId<T extends { providerRequestId?: string }>(error: unknown, details: T): T {
  if (details.providerRequestId) return details;
  const headers = getResponseHeaders(error);
  const providerRequestId = headers ? providerRequestIdFromHeaders(headers) : undefined;
  return providerRequestId ? { ...details, providerRequestId } : details;
}

export function providerRequestIdFromHeaders(headers: Record<string, string>): string | undefined {
  for (const candidate of [
    "x-request-id",
    "request-id",
    "x-amzn-requestid",
    "x-amz-request-id",
    "cf-ray",
  ]) {
    const value = Object.entries(headers).find(([name]) => name.toLowerCase() === candidate)?.[1];
    if (value?.trim()) return value.trim().slice(0, 256);
  }
  return undefined;
}

function exceptionType(error: unknown): string | undefined {
  if (error instanceof Error) return error.name || error.constructor.name;
  if (error && typeof error === "object") {
    const name = (error as { name?: unknown }).name;
    if (typeof name === "string" && name.trim()) return name.trim().slice(0, 128);
  }
  return undefined;
}
