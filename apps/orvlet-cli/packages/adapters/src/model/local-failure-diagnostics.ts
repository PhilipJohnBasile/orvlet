import { APICallError } from "ai";
import type { ModelNetworkStatusEvent } from "@orvlet/contracts";
import { getApiCallErrorData, getApiCallResponseBody, unwrapRetryError } from "./failure-inspection.js";
import { asRecord, stringProperty } from "./runner-record.js";

const MAX_LOCAL_ERROR_DIAGNOSTIC_CHARS = 512;
const LOCAL_LOG_SECRET_PATTERNS: readonly RegExp[] = [
  /\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/giu,
  /\bsk-[A-Za-z0-9_-]{8,}/gu,
  /\b(?:api[_-]?key|access[_-]?token|authorization)\s*[:=]\s*["']?[^\s"',;}]{8,}["']?/giu,
];

function sanitizeLocalErrorText(value: string | undefined): string | undefined {
  if (!value) return undefined;
  let cleaned = value.replace(/[\r\n\t\u0000-\u001f\u007f]+/gu, " ").trim();
  if (!cleaned) return undefined;
  for (const pattern of LOCAL_LOG_SECRET_PATTERNS) {
    cleaned = cleaned.replace(pattern, "[redacted]");
  }
  return cleaned.length > MAX_LOCAL_ERROR_DIAGNOSTIC_CHARS
    ? `${cleaned.slice(0, MAX_LOCAL_ERROR_DIAGNOSTIC_CHARS)}…`
    : cleaned;
}

/**
 * Extracts bounded, credential-redacted provider error diagnostics for local CLI logs only
 * (`~/.orvlet/cli/log/orvlet-YYYY-MM-DD.jsonl`). Never emitted to remote telemetry.
 */
export function extractLocalFailureDiagnostics(
  event: Extract<ModelNetworkStatusEvent, { type: "model_request_failed" | "model_retry_scheduled" }>,
  failureError?: unknown,
): Record<string, unknown> {
  const fields: Record<string, unknown> = {};
  if (event.errorCode) fields.errorCode = event.errorCode;
  if ("errorPhase" in event && event.errorPhase) fields.errorPhase = event.errorPhase;
  if ("exceptionType" in event && event.exceptionType) fields.exceptionType = event.exceptionType;
  if ("providerRequestId" in event && event.providerRequestId) {
    fields.providerRequestId = event.providerRequestId;
  }
  if (failureError === undefined) return fields;

  const unwrapped = unwrapRetryError(failureError);
  const record = asRecord(unwrapped);
  const body = getApiCallResponseBody(unwrapped);
  const data = getApiCallErrorData(unwrapped);
  const bodyRecord = asRecord(body);
  const dataRecord = asRecord(data);
  const bodyError = asRecord(bodyRecord.error ?? dataRecord.error ?? bodyRecord);
  const providerErrorCode = sanitizeLocalErrorText(
    stringProperty(bodyError, "code") ??
      stringProperty(record, "providerCode") ??
      stringProperty(record, "code"),
  );
  const providerErrorType = sanitizeLocalErrorText(
    stringProperty(bodyError, "type") ?? stringProperty(record, "providerType"),
  );
  const providerErrorMessage = sanitizeLocalErrorText(
    stringProperty(bodyError, "message") ??
      (APICallError.isInstance(unwrapped) && typeof unwrapped.responseBody === "string"
        ? unwrapped.responseBody
        : undefined),
  );
  const rawMessage = sanitizeLocalErrorText(
    unwrapped instanceof Error
      ? unwrapped.message
      : stringProperty(record, "message") ?? (typeof unwrapped === "string" ? unwrapped : undefined),
  );
  const cause = record.cause;
  const causeMessage =
    cause && cause !== unwrapped
      ? sanitizeLocalErrorText(
          cause instanceof Error ? cause.message : stringProperty(asRecord(cause), "message"),
        )
      : undefined;

  if (providerErrorCode) fields.providerErrorCode = providerErrorCode;
  if (providerErrorType) fields.providerErrorType = providerErrorType;
  if (providerErrorMessage) fields.providerErrorMessage = providerErrorMessage;
  if (rawMessage && rawMessage !== event.message && rawMessage !== providerErrorMessage) {
    fields.errorDetail = rawMessage;
  } else if (
    causeMessage &&
    causeMessage !== event.message &&
    causeMessage !== providerErrorMessage
  ) {
    fields.errorDetail = causeMessage;
  }
  if (!fields.exceptionType && unwrapped instanceof Error && unwrapped.name) {
    fields.exceptionType = unwrapped.name;
  }
  return fields;
}
