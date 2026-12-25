import {
  ModelErrorCode,
  ModelFailureReason as ModelFailureReasonValue,
  ModelRetryReason as ModelRetryReasonValue,
  type ModelErrorCode as ModelErrorCodeType,
  type ModelFailureReason,
  type ModelRetryReason,
} from "@orvlet/contracts";
import { isNetworkFailure, isTimeoutFailure } from "./failure-inspection.js";
import type { ProviderBusinessError } from "./model-execution.js";
import {
  OLLAMA_CLOUD_PLAN_OR_USAGE_LIMIT_CODE,
  OLLAMA_CLOUD_SIGN_IN_REQUIRED_CODE,
  OLLAMA_CLOUD_SIGN_IN_REQUIRED_MESSAGE,
} from "./ollama-cloud-failure.js";
import {
  MODEL_ACCESS_DENIED_CODE,
  MODEL_RETIRED_CODE,
  REQUEST_CONTROL_UNSUPPORTED_CODE,
  SERVICE_TIER_DENIED_CODE,
} from "./provider-entitlement-failure.js";

interface ProviderBusinessCodeMapping {
  code: ModelErrorCodeType;
  message?: string;
  reason: ModelFailureReason;
  retryReason: ModelRetryReason;
  retryable: boolean;
}

// Some OpenAI-compatible endpoints wrap recoverable upstream network errors in a numeric code.
const PROVIDER_NETWORK_BUSINESS_CODES = new Set(["1234"]);

const PROVIDER_INTERNAL_NETWORK_MESSAGES = new Set([
  "500 internal network error",
  "internal network error",
  "internal network failure",
]);

const TERMINAL_RATE_LIMIT_MAPPING: ProviderBusinessCodeMapping = {
  code: ModelErrorCode.ModelRateLimited,
  reason: ModelFailureReasonValue.RateLimited,
  retryReason: ModelRetryReasonValue.RateLimited,
  retryable: false,
};
const TERMINAL_BUSINESS_MAPPING: ProviderBusinessCodeMapping = {
  code: ModelErrorCode.ModelRequestFailed,
  reason: ModelFailureReasonValue.Unknown,
  retryReason: ModelRetryReasonValue.NetworkError,
  retryable: false,
};
const RETRYABLE_SERVER_ERROR_MAPPING: ProviderBusinessCodeMapping = {
  code: ModelErrorCode.ModelRequestFailed,
  reason: ModelFailureReasonValue.ServerError,
  retryReason: ModelRetryReasonValue.ServerError,
  retryable: true,
};
const RETRYABLE_NETWORK_ERROR_MAPPING: ProviderBusinessCodeMapping = {
  code: ModelErrorCode.ModelRequestFailed,
  reason: ModelFailureReasonValue.NetworkError,
  retryReason: ModelRetryReasonValue.NetworkError,
  retryable: true,
};
const RETRYABLE_RATE_LIMIT_MAPPING: ProviderBusinessCodeMapping = {
  code: ModelErrorCode.ModelRateLimited,
  reason: ModelFailureReasonValue.RateLimited,
  retryReason: ModelRetryReasonValue.RateLimited,
  retryable: true,
};
const RETRYABLE_OVERLOAD_MAPPING: ProviderBusinessCodeMapping = {
  code: ModelErrorCode.ModelRequestFailed,
  reason: ModelFailureReasonValue.ProviderOverloaded,
  retryReason: ModelRetryReasonValue.ProviderOverloaded,
  retryable: true,
};

// Self-describing error codes plus documented BYOK 4-digit API error codes (specs/custom-model-catalog.md).
// Cloud-account plan codes (3002..3010) are intentionally excluded so they remain unmapped.
const PROVIDER_BUSINESS_CODE_MAPPINGS = new Map<string, ProviderBusinessCodeMapping>([
  ["500", RETRYABLE_SERVER_ERROR_MAPPING],
  ["1120", RETRYABLE_SERVER_ERROR_MAPPING],
  ["1230", RETRYABLE_SERVER_ERROR_MAPPING],
  ["2007", RETRYABLE_SERVER_ERROR_MAPPING],
  ["1234", RETRYABLE_NETWORK_ERROR_MAPPING],
  [
    "1261",
    {
      code: ModelErrorCode.ModelContextExceeded,
      reason: ModelFailureReasonValue.ContextExceeded,
      retryReason: ModelRetryReasonValue.NetworkError,
      retryable: false,
    },
  ],
  ["1113", TERMINAL_BUSINESS_MAPPING],
  ["1302", RETRYABLE_RATE_LIMIT_MAPPING],
  ["1303", RETRYABLE_RATE_LIMIT_MAPPING],
  ["1305", RETRYABLE_RATE_LIMIT_MAPPING],
  ["1304", TERMINAL_RATE_LIMIT_MAPPING],
  ["1312", RETRYABLE_OVERLOAD_MAPPING],
]);

// Exhausted balance, spend caps and usage caps need the user to top up, change plans or wait, so
// retrying automatically cannot help. insufficient_quota is terminal regardless of any
// Retry-After header the provider sends with it.
for (const code of [
  "insufficient_quota",
  "credit_balance_exhausted",
  "organization_spend_limit_exceeded",
  "project_spend_limit_exceeded",
  "organization_usage_limit_exceeded",
  "exceeded_current_quota_error",
  "2056",
]) {
  PROVIDER_BUSINESS_CODE_MAPPINGS.set(code, TERMINAL_RATE_LIMIT_MAPPING);
}

// Ollama Cloud refusals that the user's Ollama server identified (ollama-cloud-failure.ts,
// specs/ollama-cloud-signin-v153-row-625.md). Neither is retried: signing the server in, or a plan
// or usage change, is the user's action. The plan/usage refusal keeps Ollama's own message.
PROVIDER_BUSINESS_CODE_MAPPINGS.set(OLLAMA_CLOUD_SIGN_IN_REQUIRED_CODE, {
  code: ModelErrorCode.ProviderNotConfigured,
  message: OLLAMA_CLOUD_SIGN_IN_REQUIRED_MESSAGE,
  reason: ModelFailureReasonValue.AuthFailed,
  retryReason: ModelRetryReasonValue.AuthRefresh,
  retryable: false,
});
PROVIDER_BUSINESS_CODE_MAPPINGS.set(OLLAMA_CLOUD_PLAN_OR_USAGE_LIMIT_CODE, TERMINAL_RATE_LIMIT_MAPPING);

// Refusals the provider identified (provider-entitlement-failure.ts,
// specs/model-capability-lifecycle.md). Terminal: never retried, never on another tier, never a
// model fallback reason; the relabeled message names the model and the refused setting.
for (const code of [MODEL_ACCESS_DENIED_CODE, MODEL_RETIRED_CODE]) {
  PROVIDER_BUSINESS_CODE_MAPPINGS.set(code, {
    code: ModelErrorCode.ModelNotFound,
    reason: ModelFailureReasonValue.InvalidRequest,
    retryReason: ModelRetryReasonValue.NetworkError,
    retryable: false,
  });
}
for (const code of [SERVICE_TIER_DENIED_CODE, REQUEST_CONTROL_UNSUPPORTED_CODE]) {
  PROVIDER_BUSINESS_CODE_MAPPINGS.set(code, {
    code: ModelErrorCode.InvalidModelRequest,
    reason: ModelFailureReasonValue.InvalidRequest,
    retryReason: ModelRetryReasonValue.NetworkError,
    retryable: false,
  });
}

// The Orvlet Engine refused function tools for a model whose chat template does not render them
// (specs/orvlet-engine.md, `supports_tools`). Terminal; the message names the setting that avoids it.
PROVIDER_BUSINESS_CODE_MAPPINGS.set("tools_unsupported", {
  code: ModelErrorCode.InvalidModelRequest,
  message:
    "This model's chat template does not support native tool calls. Set its Tool calling to Text in the model settings, or choose a tool-capable model.",
  reason: ModelFailureReasonValue.InvalidRequest,
  retryReason: ModelRetryReasonValue.NetworkError,
  retryable: false,
});

// "rate_limited" is the Apple Foundation Models bridge's code, also in an SSE error chunk after the
// stream's 200 status (specs/foundation-models-supervision.md).
for (const code of ["rate_limit_reached_error", "rate_limit_error", "rate_limited", "rate_limit_exceeded"]) {
  PROVIDER_BUSINESS_CODE_MAPPINGS.set(code, RETRYABLE_RATE_LIMIT_MAPPING);
}

// Apple's on-device model declining a request because of its safety guardrails: not retryable and
// never a reason to switch models; the default message says what happened.
PROVIDER_BUSINESS_CODE_MAPPINGS.set("guardrail_violation", {
  code: ModelErrorCode.InvalidModelRequest,
  message:
    "Apple's on-device model declined this request because of its safety guardrails. Rephrase the request or choose another model.",
  reason: ModelFailureReasonValue.InvalidRequest,
  retryReason: ModelRetryReasonValue.NetworkError,
  retryable: false,
});

for (const code of ["engine_overloaded_error", "overloaded_error", "server_is_overloaded"]) {
  PROVIDER_BUSINESS_CODE_MAPPINGS.set(code, RETRYABLE_OVERLOAD_MAPPING);
}

export function getProviderBusinessCodeMapping(
  providerCode: string,
): ProviderBusinessCodeMapping | undefined {
  return PROVIDER_BUSINESS_CODE_MAPPINGS.get(providerCode);
}

export function isRetryableProviderBusinessNetworkFailure(
  error: ProviderBusinessError,
  providerCode: string | undefined,
): boolean {
  if (providerCode) {
    // An AI SDK SSE error chunk can carry an underlying ECONNRESET as ProviderBusinessError.providerCode.
    // That is still a transport failure, so it keeps network-error retry semantics instead of being
    // classified as an unknown business error.
    if (isNetworkFailure(providerCode)) {
      return true;
    }
    if (PROVIDER_NETWORK_BUSINESS_CODES.has(providerCode)) {
      return true;
    }

    const normalizedCode = providerCode.toLowerCase();
    if (normalizedCode === "network_error" || normalizedCode === "network_error_retryable") {
      return true;
    }
  }

  return isProviderBusinessInternalNetworkFailure(error);
}

export function isRetryableProviderBusinessTimeoutFailure(
  error: ProviderBusinessError,
  providerCode: string | undefined,
  statusCode?: number,
): boolean {
  // AI SDK/SSE error chunks may wrap underlying headers/body timeouts in ProviderBusinessError.providerCode.
  // These errors are not genuine provider business errors and must keep normal timeout retry semantics.
  return isTimeoutFailure(
    error,
    providerCode,
    statusCode ?? error.statusCode ?? error.responseStatus,
  );
}

function isProviderBusinessInternalNetworkFailure(error: ProviderBusinessError): boolean {
  if (readResponseBodyErrorType(error.responseBodySummary) !== "api_error") {
    return false;
  }

  const normalizedMessage =
    normalizeProviderMessage(error.providerMessage) ??
    normalizeProviderMessage(error.message) ??
    normalizeProviderMessage(readResponseBodyErrorMessage(error.responseBodySummary));
  return normalizedMessage ? PROVIDER_INTERNAL_NETWORK_MESSAGES.has(normalizedMessage) : false;
}

function readResponseBodyErrorType(summary: unknown): string | undefined {
  return normalizeProviderMessage(asRecord(asRecord(summary).error).type);
}

function readResponseBodyErrorMessage(summary: unknown): string | undefined {
  return stringValue(asRecord(asRecord(summary).error).message);
}

function normalizeProviderMessage(value: unknown): string | undefined {
  const text = stringValue(value)?.trim().toLowerCase();
  return text && text.length > 0 ? text : undefined;
}

function stringValue(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

function asRecord(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" ? (value as Record<string, unknown>) : {};
}
