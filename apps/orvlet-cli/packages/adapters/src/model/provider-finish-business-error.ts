import type { AiSdkProviderKind, ProviderBusinessErrorOptions } from "./model-execution.js";
import { isProviderCodeShaped, ProviderBusinessError } from "./model-execution.js";
import { getHttpResponseStatus, getResponseHeaders } from "./failure-inspection.js";
import { asRecord, stringProperty } from "./runner-record.js";

export { isProviderCodeShaped } from "./model-execution.js";

export const BRACKETED_BUSINESS_CODE_PATTERN = /^\[(\d{4})\](?=\[)/;
const PROVIDER_BUSINESS_ERROR_WRAPPER_CODE = "PROVIDER_BUSINESS_ERROR";

interface DetectProviderBusinessFinishErrorOptions {
  providerId: string;
  providerKind?: AiSdkProviderKind | string;
  source: unknown;
}

export function detectProviderBusinessFinishError(
  options: DetectProviderBusinessFinishErrorOptions,
): ProviderBusinessError | undefined {
  const record = asRecord(options.source);
  if (!isFinishLikeRecord(record)) {
    return undefined;
  }

  const rawFinishReason = readRawFinishReason(record);
  const extracted = extractBusinessFailurePayload(record);
  const errorPayload = asRecord(record.error);
  const providerCode =
    extracted.providerCode ??
    normalizeProviderCode(record.providerCode) ??
    normalizeProviderCode(errorPayload?.code);

  // AI SDK error chunks often carry only an ordinary Error.message (such as "rate limited") and no
  // business code. Treating any message as a business signal would turn plain rate-limit errors into
  // ProviderBusinessError, so a message alone is not enough.
  const hasBusinessSignal =
    providerCode !== undefined ||
    rawFinishReason === "provider_success_false" ||
    record.isProviderBusinessError === true ||
    record.name === "ProviderBusinessError";

  if (!hasBusinessSignal) {
    return undefined;
  }

  const errorOptions: ProviderBusinessErrorOptions = {
    providerId: options.providerId,
    providerKind: normalizeProviderKind(options.providerKind),
    providerCode,
    providerMessage:
      extracted.providerMessage ??
      normalizeStringish(record.providerMessage) ??
      normalizeStringish(record.message) ??
      (rawFinishReason === "provider_success_false"
        ? "Provider returned a business error."
        : undefined),
    providerRequestId: extracted.providerRequestId,
    responseBodySummary: extracted.responseBodySummary,
    // AI SDK error chunks re-wrap business errors from the fetch layer; without responseHeaders the
    // rebuilt ProviderBusinessError would lose Retry-After before the retry decision.
    responseHeaders: extracted.responseHeaders,
    responseStatus: extracted.responseStatus,
    statusCode: extracted.statusCode,
  };

  return new ProviderBusinessError(errorOptions);
}

function normalizeProviderKind(value: AiSdkProviderKind | string | undefined): AiSdkProviderKind {
  return value === "openai" || value === "anthropic" || value === "openai-compatible"
    ? value
    : "openai-compatible";
}

function isFinishLikeRecord(record: Record<string, unknown>): boolean {
  const chunkType = stringProperty(record, "type");
  if (chunkType === "finish" || chunkType === "error") {
    return true;
  }

  if (stringProperty(record, "finishReason") || readRawFinishReason(record)) {
    return true;
  }

  if (record.isProviderBusinessError === true || record.name === "ProviderBusinessError") {
    return true;
  }

  return false;
}

function readRawFinishReason(record: Record<string, unknown>): string | undefined {
  return (
    stringProperty(record, "rawFinishReason") ??
    stringProperty(asRecord(record.providerMetadata), "rawFinishReason")
  );
}

function extractBusinessFailurePayload(record: Record<string, unknown>) {
  const candidates = collectCandidateRecords(record);
  const providerCode = candidates.map(readProviderCode).find(Boolean);
  const providerMessage = candidates.map(readProviderMessage).find(Boolean);
  const providerRequestId = candidates.map(readProviderRequestId).find(Boolean);
  const responseHeaders = candidates.map(getResponseHeaders).find(Boolean);
  const responseBodySummary = candidates.find(hasBusinessSignal);
  const responseStatus = candidates.map(getHttpResponseStatus).find((value) => value !== undefined);
  const statusCode = candidates.map(readStatusCode).find((value) => value !== undefined);

  return {
    providerCode,
    providerMessage,
    providerRequestId,
    responseHeaders,
    responseBodySummary,
    responseStatus,
    statusCode,
  };
}

function collectCandidateRecords(record: Record<string, unknown>): Record<string, unknown>[] {
  const result: Record<string, unknown>[] = [];
  const seen = new WeakSet<object>();
  const queue: unknown[] = [record];

  while (queue.length > 0) {
    const current = queue.shift();
    if (!current || typeof current !== "object") {
      continue;
    }
    if (seen.has(current)) {
      continue;
    }
    seen.add(current);

    if (Array.isArray(current)) {
      for (const item of current) {
        queue.push(item);
      }
      continue;
    }

    const currentRecord = current as Record<string, unknown>;
    result.push(currentRecord);

    queue.push(
      currentRecord.providerMetadata,
      currentRecord.response,
      asRecord(currentRecord.response).body,
      currentRecord.body,
      currentRecord.error,
      currentRecord.data,
      currentRecord.choices,
    );

    // A business error may appear only deep inside the JSON of an AI SDK finish chunk (for example in
    // response.body). Scanning a fixed chain of fields would miss it and core would misreport the
    // turn as a suspicious empty completion.
    for (const nested of Object.values(currentRecord)) {
      if (nested && typeof nested === "object") {
        queue.push(nested);
      }
    }
  }

  return result;
}

function readProviderCode(record: Record<string, unknown>): string | undefined {
  const errorRecord = asRecord(record.error);
  const contextRecord = asRecord(record.context);
  const value =
    normalizeProviderCode(record.providerCode) ??
    normalizeProviderCode(errorRecord?.providerCode) ??
    normalizeProviderCode(contextRecord?.providerCode) ??
    normalizeProviderCode(record.error_code) ??
    normalizeProviderCode(errorRecord?.error_code) ??
    // When a ProviderBusinessError re-enters an AI SDK chunk, the outer code is the wrapper code and
    // the real code lives in providerCode or the nested body, so the wrapper must not end the scan.
    normalizeProviderCode(record.code) ??
    normalizeProviderCode(errorRecord?.code) ??
    normalizeProviderCode(contextRecord?.code) ??
    // Some OpenAI-compatible SSE error chunks omit a structured `code` field and carry a strict
    // `[NNNN][...][request_id]` prefix in the message instead. Match only this strict prefix so
    // ordinary prose error messages are never misclassified as business codes.
    readBracketedNumericBusinessCode(record.message) ??
    readBracketedNumericBusinessCode(record.providerMessage) ??
    readBracketedNumericBusinessCode(errorRecord?.message) ??
    readBracketedNumericBusinessCode(errorRecord?.providerMessage) ??
    readBracketedNumericBusinessCode(contextRecord?.message) ??
    readBracketedNumericBusinessCode(contextRecord?.providerMessage);
  return value;
}

function readProviderMessage(record: Record<string, unknown>): string | undefined {
  const errorRecord = asRecord(record.error);
  const contextRecord = asRecord(record.context);
  return (
    normalizeStringish(record.msg) ??
    normalizeStringish(record.providerMessage) ??
    normalizeStringish(record.message) ??
    normalizeStringish(errorRecord?.msg) ??
    normalizeStringish(errorRecord?.providerMessage) ??
    normalizeStringish(errorRecord?.message) ??
    normalizeStringish(contextRecord?.providerMessage) ??
    normalizeStringish(contextRecord?.msg) ??
    normalizeStringish(contextRecord?.message)
  );
}

function readProviderRequestId(record: Record<string, unknown>): string | undefined {
  const errorRecord = asRecord(record.error);
  return (
    normalizeStringish(record.request_id) ??
    normalizeStringish(record.requestId) ??
    normalizeStringish(record.id) ??
    normalizeStringish(errorRecord.request_id) ??
    normalizeStringish(errorRecord.requestId) ??
    normalizeStringish(errorRecord.id)
  );
}

function readStatusCode(record: Record<string, unknown>): number | undefined {
  return toFiniteNumber(record.statusCode) ?? toFiniteNumber(record.status);
}

function hasBusinessSignal(record: Record<string, unknown>): boolean {
  return Boolean(
    readProviderCode(record) ||
    readProviderMessage(record) ||
    (Array.isArray(record.allowed_models) && record.allowed_models.length > 0),
  );
}

function normalizeStringish(value: unknown): string | undefined {
  if (typeof value === "number" && Number.isFinite(value)) {
    return String(Math.trunc(value));
  }
  if (typeof value !== "string") {
    return undefined;
  }

  const normalized = value.trim();
  return normalized.length > 0 ? normalized : undefined;
}

function normalizeProviderCode(value: unknown): string | undefined {
  const normalized = normalizeStringish(value);
  if (normalized !== undefined && !isProviderCodeShaped(normalized)) {
    return undefined;
  }
  return normalized?.toUpperCase() === PROVIDER_BUSINESS_ERROR_WRAPPER_CODE
    ? undefined
    : normalized;
}

function readBracketedNumericBusinessCode(value: unknown): string | undefined {
  const message = normalizeStringish(value);
  const match = message?.match(BRACKETED_BUSINESS_CODE_PATTERN);
  return match?.[1];
}

function toFiniteNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}
