// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/adapters/test/local-error-logging.test.ts
// specs/orvlet-engine.md "Engine log": local model-request failure logs preserve bounded,
// credential-redacted provider error diagnostics instead of only generic status messages.
import assert from "node:assert/strict";
import test from "node:test";
import { APICallError } from "ai";
import { ModelFailureReason, ModelTransportKind, createTraceId, type Logger } from "@orvlet/contracts";
import { publishModelStatus } from "../src/model/runner-status.js";

test("model.request.failed logs redacted provider error diagnostics locally", async () => {
  const entries: Array<{ level: string; message: string; context?: Record<string, unknown> }> = [];
  const logger: Logger = {
    debug(message, context) {
      entries.push({ level: "debug", message, context });
    },
    info(message, context) {
      entries.push({ level: "info", message, context });
    },
    warn(message, context) {
      entries.push({ level: "warn", message, context });
    },
    error(message, _error, context) {
      entries.push({ level: "error", message, context });
    },
    child() {
      return logger;
    },
  };

  const apiError = new APICallError({
    message: "Bad Gateway: Bearer supersecret-token-12345 failed",
    url: "http://127.0.0.1:11435/v1/chat/completions",
    requestBodyValues: {},
    statusCode: 502,
    responseBody: JSON.stringify({
      error: {
        type: "server_error",
        code: "chat_template_error",
        message: "Unexpected keyword argument 'sort_keys' with key sk-orvlet-FAKE-SECRET-999999",
      },
    }),
  });

  await publishModelStatus(
    {
      attempt: 1,
      baseURL: "http://127.0.0.1:11435/v1",
      durationMs: 74,
      errorCode: "model_request_failed",
      errorPhase: "stream",
      exceptionType: "AI_APICallError",
      maxAttempts: 11,
      message: "Provider returned a server error.",
      modelCall: {
        agentKind: "main",
        callKind: "main_turn",
        reasoning: {
          capability: "unknown",
          effectiveControl: "provider_default",
          effectiveLevel: "unknown",
          effectiveState: "unknown",
          requestedControl: "provider_default",
          requestedLevel: undefined,
          requestedState: "provider_default",
        },
      },
      modelId: "library/my-models/mlx-community--Inkling-2-Mini-oQ4e-mtp",
      modelRequestSessionType: "interactive",
      providerId: "orvlet-engine",
      providerKind: "openai-compatible",
      reason: ModelFailureReason.ServerError,
      requestId: "req-1",
      retryable: true,
      statusCode: 502,
      streamOutputCommitted: false,
      timestamp: new Date().toISOString(),
      traceId: createTraceId(),
      transport: ModelTransportKind.Sse,
      type: "model_request_failed",
    },
    {
      failureError: apiError,
      logger,
    },
  );

  assert.equal(entries.length, 1);
  const ctx = entries[0]!.context ?? {};
  assert.equal(ctx.event, "model.request.failed");
  assert.equal(ctx.statusCode, 502);
  assert.equal(ctx.errorCode, "model_request_failed");
  assert.equal(ctx.providerErrorCode, "chat_template_error");
  assert.equal(ctx.providerErrorType, "server_error");
  assert.match(String(ctx.providerErrorMessage ?? ""), /Unexpected keyword argument 'sort_keys'/);
  assert.equal(JSON.stringify(ctx).includes("supersecret-token-12345"), false, "bearer token redacted");
  assert.equal(JSON.stringify(ctx).includes("sk-orvlet-FAKE-SECRET-999999"), false, "sk secret redacted");
});
