// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/adapters/test/engine-template-rejection.test.ts
// A conversation the Orvlet Engine's chat template rejects is a request error the task shows, not a
// server fault to reconnect through (specs/orvlet-engine.md, "Role alternation").
import assert from "node:assert/strict";
import test from "node:test";
import { APICallError } from "ai";
import { classifyModelFailure, isRetryableFailure } from "../src/model/failure-classifier.ts";

const engineMessage =
  "The loaded model's chat template rejected this conversation: Conversation roles must alternate user/assistant/user/assistant/...";

function engineError(statusCode: number, body: Record<string, unknown>): APICallError {
  const responseBody = JSON.stringify(body);
  return new APICallError({
    message: engineMessage,
    url: "http://127.0.0.1:43123/v1/chat/completions",
    requestBodyValues: {},
    statusCode,
    responseHeaders: { "content-type": "application/json" },
    responseBody,
    data: body,
    isRetryable: statusCode >= 500,
  });
}

test("the engine's chat_template_rejected 400 ends the request once with the template's message", () => {
  const failure = classifyModelFailure(
    engineError(400, { error: { type: "invalid_request_error", message: engineMessage, code: "chat_template_rejected" } }),
  );
  assert.equal(failure.retryable, false);
  assert.equal(isRetryableFailure(failure), false);
  assert.equal(failure.reason, "invalid_request");
  assert.equal(failure.statusCode, 400);
  assert.equal(failure.message, engineMessage);
});

test("before the fix the same rejection was a retryable 502", () => {
  const failure = classifyModelFailure(engineError(502, { error: { type: "server_error", message: engineMessage } }));
  assert.equal(failure.retryable, true);
});

test("the engine's tools_unsupported 400 names the Tool calling setting that avoids it", () => {
  const failure = classifyModelFailure(
    engineError(400, {
      error: {
        type: "invalid_request_error",
        message: "The loaded model's chat template does not support tool calls. Choose a tool-capable model.",
        code: "tools_unsupported",
      },
    }),
  );
  assert.equal(failure.retryable, false);
  assert.equal(failure.statusCode, 400);
  assert.match(failure.message, /Set its Tool calling to Text/u);
});
